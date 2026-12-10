package test

import (
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"cpa-usage-ranking/internal/httpserver"
	"cpa-usage-ranking/internal/models"
	"cpa-usage-ranking/internal/storage"
	"github.com/gin-gonic/gin"
)

func TestPublicModelsEndpointCORSHeadersETagAndHotSwap(t *testing.T) {
	gin.SetMode(gin.TestMode)
	ctx := context.Background()
	dir := t.TempDir()
	db, err := storage.Open(ctx, filepath.Join(dir, "ranking.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := storage.InitSchema(ctx, db.Writer); err != nil {
		t.Fatal(err)
	}

	v1 := `{"currency":"USD","price_unit":"per_million_tokens","models":[{"model_name":"alpha","alias":["a1"],"prices":{"default":{"input":"1"}}}]}`
	v2 := `{"currency":"USD","price_unit":"per_million_tokens","models":[{"model_name":"alpha","alias":["a1"],"prices":{"default":{"input":"1"}}},{"model_name":"beta","alias":[],"prices":{}}]}`
	seedPath := filepath.Join(dir, "seed.json")
	if err := os.WriteFile(seedPath, []byte(v1), 0o600); err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	upstreamBody := v2
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		body := upstreamBody
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, body)
	}))
	defer upstream.Close()

	persistPath := models.PersistPath(filepath.Join(dir, "ranking.db"))
	mgr, err := models.NewManager(ctx, db.Writer, models.ManagerOptions{
		SeedPath:    seedPath,
		PersistPath: persistPath,
		RemoteURL:   upstream.URL + "/models.json",
	})
	if err != nil {
		t.Fatal(err)
	}
	defer mgr.Close()

	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	router := httpserver.NewRouter(logger)
	publicRead, err := httpserver.NewPublicRead(httpserver.DefaultPublicReadOptions())
	if err != nil {
		t.Fatal(err)
	}
	if err := httpserver.MountModels(router, mgr, publicRead); err != nil {
		t.Fatal(err)
	}

	call := func(method, path, ifNoneMatch string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, nil)
		if ifNoneMatch != "" {
			req.Header.Set("If-None-Match", ifNoneMatch)
		}
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec
	}
	assertCORS := func(t *testing.T, rec *httptest.ResponseRecorder) {
		t.Helper()
		if rec.Header().Get("Access-Control-Allow-Origin") != "*" ||
			rec.Header().Get("Access-Control-Allow-Methods") != "GET, HEAD, OPTIONS" ||
			rec.Header().Get("Access-Control-Allow-Headers") != "Accept, If-None-Match, Cache-Control" ||
			rec.Header().Get("Access-Control-Expose-Headers") != "ETag, Retry-After" {
			t.Fatalf("missing public read CORS headers: %+v", rec.Header())
		}
	}

	// 删除种子文件以证明 GET /v1/models 直接读取内存快照，不触盘。
	if err := os.Remove(seedPath); err != nil {
		t.Fatal(err)
	}

	wantETagV1 := fmt.Sprintf(`"%x"`, sha256.Sum256([]byte(v1)))
	getV1 := call(http.MethodGet, "/v1/models", "")
	if getV1.Code != http.StatusOK || getV1.Body.String() != v1 || getV1.Header().Get("ETag") != wantETagV1 ||
		getV1.Header().Get("Cache-Control") != "no-cache" || getV1.Header().Get("Content-Type") != "application/json; charset=utf-8" {
		t.Fatalf("GET /v1/models v1: status=%d headers=%+v body=%q", getV1.Code, getV1.Header(), getV1.Body.String())
	}
	assertCORS(t, getV1)

	revalV1 := call(http.MethodGet, "/v1/models", wantETagV1)
	if revalV1.Code != http.StatusNotModified || revalV1.Body.Len() != 0 || revalV1.Header().Get("ETag") != wantETagV1 {
		t.Fatalf("GET 304: status=%d len=%d etag=%q", revalV1.Code, revalV1.Body.Len(), revalV1.Header().Get("ETag"))
	}
	assertCORS(t, revalV1)

	headV1 := call(http.MethodHead, "/v1/models", "")
	if headV1.Code != http.StatusOK || headV1.Body.Len() != 0 || headV1.Header().Get("ETag") != wantETagV1 ||
		headV1.Header().Get("Cache-Control") != "no-cache" || headV1.Header().Get("Content-Type") != "application/json; charset=utf-8" {
		t.Fatalf("HEAD /v1/models: status=%d len=%d headers=%+v", headV1.Code, headV1.Body.Len(), headV1.Header())
	}
	assertCORS(t, headV1)

	opt := call(http.MethodOptions, "/v1/models", "")
	if opt.Code != http.StatusNoContent || opt.Body.Len() != 0 {
		t.Fatalf("OPTIONS /v1/models: status=%d len=%d", opt.Code, opt.Body.Len())
	}
	assertCORS(t, opt)

	// 精确路由与方法边界。
	if got := call(http.MethodGet, "/v1/models/", "").Code; got != http.StatusNotFound {
		t.Fatalf("trailing slash status=%d, want 404", got)
	}
	if got := call(http.MethodPost, "/v1/models", "").Code; got != http.StatusMethodNotAllowed {
		t.Fatalf("POST /v1/models status=%d, want 405", got)
	}

	// 热更新后立刻切换至新快照与新 ETag，旧 ETag 不再命中 304。
	res, err := mgr.Refresh(ctx)
	if err != nil || !res.Updated || res.ModelCount != 2 {
		t.Fatalf("refresh to v2: res=%+v err=%v", res, err)
	}
	wantETagV2 := fmt.Sprintf(`"%x"`, sha256.Sum256([]byte(v2)))
	stale := call(http.MethodGet, "/v1/models", wantETagV1)
	if stale.Code != http.StatusOK || stale.Body.String() != v2 || stale.Header().Get("ETag") != wantETagV2 {
		t.Fatalf("stale ETag after swap: status=%d etag=%q body=%q", stale.Code, stale.Header().Get("ETag"), stale.Body.String())
	}
	fresh := call(http.MethodGet, "/v1/models", wantETagV2)
	if fresh.Code != http.StatusNotModified || fresh.Body.Len() != 0 {
		t.Fatalf("fresh ETag after swap: status=%d len=%d", fresh.Code, fresh.Body.Len())
	}
}
