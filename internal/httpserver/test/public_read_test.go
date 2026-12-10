package test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"cpa-usage-ranking/internal/avatars"
	"cpa-usage-ranking/internal/cache"
	"cpa-usage-ranking/internal/httpserver"
	"cpa-usage-ranking/internal/leaderboard"
	"cpa-usage-ranking/internal/models"
	"cpa-usage-ranking/internal/statistics"
	"cpa-usage-ranking/internal/storage"
	"github.com/gin-gonic/gin"
)

type staticModelCatalog struct {
	snap models.Snapshot
}

func (s staticModelCatalog) Snapshot() models.Snapshot { return s.snap }

func newStaticModelCatalog(body string) staticModelCatalog {
	return staticModelCatalog{snap: models.Snapshot{JSON: []byte(body), ETag: `"models-etag-v1"`}}
}

func newReadyLeaderboardCache(t *testing.T, seats int) *cache.Cache {
	t.Helper()
	ctx := context.Background()
	db, err := storage.Open(ctx, filepath.Join(t.TempDir(), "public-read.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	if err := storage.InitSchema(ctx, db.Writer); err != nil {
		t.Fatal(err)
	}
	cat, err := models.LoadBytes([]byte(`{
		"currency":"USD",
		"price_unit":"per_million_tokens",
		"models":[{"model_name":"claude-opus","alias":[],"prices":{"default":{"input":"5","output":"25","cache_read":"0.5","cache_write":"6.25"}}}]
	}`))
	if err != nil {
		t.Fatal(err)
	}
	reg, err := models.Register(ctx, db.Writer, cat)
	if err != nil {
		t.Fatal(err)
	}
	modelID, _ := reg.CanonicalID("claude-opus")
	for i := 1; i <= seats; i++ {
		name := "Participant-" + strconv.Itoa(i) + "-LongDisplayName"
		serverID := "550e8400-e29b-41d4-a716-" + strings.Repeat("0", 12-len(strconv.Itoa(i))) + strconv.Itoa(i)
		_, err = db.Writer.Exec(`INSERT INTO clients(id,github_id,server_id,display_name,avatar_id,avatar_url,created_at_ms) VALUES(?,?,?,?,1,?,0)`,
			i, i, serverID, name, "https://avatars.githubusercontent.com/u/"+strconv.Itoa(i)+"?v=4")
		if err != nil {
			t.Fatal(err)
		}
		_, err = db.Writer.Exec(`INSERT INTO daily_reports(day,client_id,received_at_ms) VALUES('2026-12-31',?,0)`, i)
		if err != nil {
			t.Fatal(err)
		}
		tokens := int64(1000000 + i*1000)
		_, err = db.Writer.Exec(`INSERT INTO daily_stats VALUES
			('2026-12-31',?,0,?,800000,200000,300000,50000,20000,50,49,15000,50,60000,50),
			('2026-12-31',?,?,?,800000,200000,300000,50000,20000,50,49,15000,50,60000,50)`,
			i, tokens, i, modelID, tokens)
		if err != nil {
			t.Fatal(err)
		}
	}
	reader, err := statistics.NewReader(db.Reader, 1000, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	opts := cache.DefaultOptions()
	opts.Interval = time.Hour
	opts.Now = func() time.Time { return time.Date(2026, 12, 31, 12, 0, 0, 0, time.UTC) }
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	service, err := cache.New(reader, leaderboard.ItemsWithModels(func() *models.Registry { return reg }), opts, logger)
	if err != nil {
		t.Fatal(err)
	}
	worker, cancel := context.WithCancel(ctx)
	done := make(chan error, 1)
	go func() { done <- service.Run(worker) }()
	t.Cleanup(func() { cancel(); <-done })
	deadline := time.Now().Add(5 * time.Second)
	for {
		if _, err := service.Current(); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("cache did not initialize")
		}
		time.Sleep(time.Millisecond)
	}
	return service
}

func assertPublicReadCORSHeaders(t *testing.T, headers http.Header) {
	t.Helper()
	if headers.Get("Access-Control-Allow-Origin") != "*" ||
		headers.Get("Access-Control-Allow-Methods") != "GET, HEAD, OPTIONS" ||
		headers.Get("Access-Control-Allow-Headers") != "Accept, If-None-Match, Cache-Control" ||
		headers.Get("Access-Control-Expose-Headers") != "ETag, Retry-After" {
		t.Fatalf("unexpected public read CORS headers: %+v", headers)
	}
}

func assertPublicReadRateLimited(t *testing.T, rec *httptest.ResponseRecorder, head bool) {
	t.Helper()
	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("status = %d, want 429; body=%q", rec.Code, rec.Body.String())
	}
	assertPublicReadCORSHeaders(t, rec.Header())
	retryAfter, err := strconv.Atoi(rec.Header().Get("Retry-After"))
	if err != nil || retryAfter < 1 {
		t.Fatalf("Retry-After = %q, want positive integer", rec.Header().Get("Retry-After"))
	}
	if !strings.Contains(rec.Header().Get("Content-Type"), "application/json") {
		t.Fatalf("Content-Type = %q", rec.Header().Get("Content-Type"))
	}
	if head {
		if rec.Body.Len() != 0 {
			t.Fatalf("HEAD 429 wrote body: %q", rec.Body.String())
		}
		return
	}
	var payload struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("invalid 429 JSON: %v body=%q", err, rec.Body.String())
	}
	if payload.Error.Code != "public_read_rate_limited" || payload.Error.Message == "" {
		t.Fatalf("unexpected 429 payload: %+v", payload)
	}
}

func TestPublicReadRateLimitCORSHeadOptionsAndSharedQuota(t *testing.T) {
	now := time.Date(2026, 12, 31, 12, 0, 0, 0, time.UTC)
	opts := httpserver.DefaultPublicReadOptions()
	opts.SourceRequestsPerMinute = 4
	opts.GlobalRequestsPerMinute = 100
	opts.Now = func() time.Time { return now }

	publicRead, err := httpserver.NewPublicRead(opts)
	if err != nil {
		t.Fatal(err)
	}
	service := newReadyLeaderboardCache(t, 1)
	modelsSrc := newStaticModelCatalog(`{"currency":"USD","price_unit":"per_million_tokens","models":[]}`)

	webDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(webDir, "index.html"), []byte("<!doctype html>ok"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(webDir, "assets"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(webDir, "assets", "app.js"), []byte("console.log(1)"), 0o600); err != nil {
		t.Fatal(err)
	}
	frontend, err := httpserver.OpenFrontend(webDir)
	if err != nil {
		t.Fatal(err)
	}
	defer frontend.Close()

	avatarFiles := avatars.BuiltinFS()
	avatarCatalog, err := avatars.Load(avatarFiles)
	if err != nil {
		t.Fatal(err)
	}

	router := httpserver.NewRouterWithReadiness(quietLogger(), func(context.Context) bool { return true })
	if err := httpserver.MountLeaderboards(router, service, publicRead); err != nil {
		t.Fatal(err)
	}
	if err := httpserver.MountModels(router, modelsSrc, publicRead); err != nil {
		t.Fatal(err)
	}
	// 验证后续路由（如 PR3 的 /v1/insights/*）直接复用同一中间件并共享配额。
	publicRead.Mount(router, "/v1/insights/test", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"ok": true})
	})
	if err := httpserver.MountAvatars(router, avatarCatalog, avatarFiles); err != nil {
		t.Fatal(err)
	}
	frontend.Mount(router)

	do := func(method, path, ifNoneMatch string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, nil)
		req.RemoteAddr = "198.51.100.7:12345"
		req.Header.Set("Origin", "https://dashboard.example")
		if ifNoneMatch != "" {
			req.Header.Set("If-None-Match", ifNoneMatch)
		}
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec
	}

	// OPTIONS 预检不消耗额度，即使多次发送仍返回 204 和 CORS。
	for i := 0; i < 6; i++ {
		for _, path := range []string{"/v1/leaderboards/overall/today", "/v1/models", "/v1/insights/test"} {
			rec := do(http.MethodOptions, path, "")
			if rec.Code != http.StatusNoContent || rec.Body.Len() != 0 {
				t.Fatalf("OPTIONS %s: %d %q", path, rec.Code, rec.Body.String())
			}
			assertPublicReadCORSHeaders(t, rec.Header())
		}
	}

	// 1/4: GET 排行榜
	if rec := do(http.MethodGet, "/v1/leaderboards/overall/today", ""); rec.Code != http.StatusOK {
		t.Fatalf("req 1: %d %s", rec.Code, rec.Body.String())
	}
	// 2/4: GET /v1/models
	modelsRec := do(http.MethodGet, "/v1/models", "")
	if modelsRec.Code != http.StatusOK {
		t.Fatalf("req 2: %d %s", modelsRec.Code, modelsRec.Body.String())
	}
	etag := modelsRec.Header().Get("ETag")
	// 3/4: 条件 GET 返回 304，仍计入限流额度。
	notMod := do(http.MethodGet, "/v1/models", etag)
	if notMod.Code != http.StatusNotModified {
		t.Fatalf("req 3: %d %s", notMod.Code, notMod.Body.String())
	}
	// 4/4: HEAD 计入限流额度。
	headOK := do(http.MethodHead, "/v1/leaderboards/overall/today", "")
	if headOK.Code != http.StatusOK || headOK.Body.Len() != 0 {
		t.Fatalf("req 4: %d %q", headOK.Code, headOK.Body.String())
	}

	// 额度耗尽后，所有挂载到公开只读中间件的路由均返回 429 + CORS + Retry-After。
	assertPublicReadRateLimited(t, do(http.MethodGet, "/v1/leaderboards/overall/today", ""), false)
	assertPublicReadRateLimited(t, do(http.MethodGet, "/v1/models", etag), false)
	assertPublicReadRateLimited(t, do(http.MethodGet, "/v1/insights/test", ""), false)
	assertPublicReadRateLimited(t, do(http.MethodHead, "/v1/leaderboards/overall/today", ""), true)
	assertPublicReadRateLimited(t, do(http.MethodHead, "/v1/models", ""), true)

	// 超限后 OPTIONS 仍返回 204 和 CORS。
	optAfter := do(http.MethodOptions, "/v1/leaderboards/overall/today", "")
	if optAfter.Code != http.StatusNoContent || optAfter.Body.Len() != 0 {
		t.Fatalf("OPTIONS after limit: %d %q", optAfter.Code, optAfter.Body.String())
	}
	assertPublicReadCORSHeaders(t, optAfter.Header())

	// 页面、/assets/*、/avatars/*、/healthz、/readyz 不受公开只读限流影响。
	for _, path := range []string{"/", "/assets/app.js", "/avatars/catalog.json", "/healthz", "/readyz"} {
		rec := do(http.MethodGet, path, "")
		if rec.Code != http.StatusOK {
			t.Fatalf("non-public-read route %s affected by rate limit: %d %s", path, rec.Code, rec.Body.String())
		}
	}

	// 窗口到期后恢复放行。
	now = now.Add(time.Minute)
	if rec := do(http.MethodGet, "/v1/leaderboards/overall/today", ""); rec.Code != http.StatusOK {
		t.Fatalf("after window reset: %d %s", rec.Code, rec.Body.String())
	}
}

func TestPublicReadTrustedProxyAndIPv6Grouping(t *testing.T) {
	now := time.Date(2026, 12, 31, 12, 0, 0, 0, time.UTC)
	newRouter := func(proxies []string) *gin.Engine {
		opts := httpserver.DefaultPublicReadOptions()
		opts.SourceRequestsPerMinute = 2
		opts.GlobalRequestsPerMinute = 100
		opts.Now = func() time.Time { return now }
		publicRead, err := httpserver.NewPublicRead(opts)
		if err != nil {
			t.Fatal(err)
		}
		router := httpserver.NewRouter(quietLogger())
		if err := router.SetTrustedProxies(proxies); err != nil {
			t.Fatal(err)
		}
		if err := httpserver.MountModels(router, newStaticModelCatalog(`{"models":[]}`), publicRead); err != nil {
			t.Fatal(err)
		}
		return router
	}

	send := func(router *gin.Engine, remote, xff string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, "/v1/models", nil)
		req.RemoteAddr = remote
		if xff != "" {
			req.Header.Set("X-Forwarded-For", xff)
		}
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec
	}

	// 未配置受信代理时忽略 X-Forwarded-For，全部共用代理连接 IP 额度。
	untrusted := newRouter(nil)
	if rec := send(untrusted, "10.0.0.1:1000", "203.0.113.1"); rec.Code != http.StatusOK {
		t.Fatalf("untrusted 1: %d", rec.Code)
	}
	if rec := send(untrusted, "10.0.0.1:1001", "203.0.113.2"); rec.Code != http.StatusOK {
		t.Fatalf("untrusted 2: %d", rec.Code)
	}
	assertPublicReadRateLimited(t, send(untrusted, "10.0.0.1:1002", "203.0.113.3"), false)

	// 配置受信代理后按真实客户端 IP 计数，IPv6 按 /64 归并。
	trusted := newRouter([]string{"10.0.0.1"})
	if rec := send(trusted, "10.0.0.1:1000", "203.0.113.10"); rec.Code != http.StatusOK {
		t.Fatalf("client A 1: %d", rec.Code)
	}
	if rec := send(trusted, "10.0.0.1:1001", "203.0.113.10"); rec.Code != http.StatusOK {
		t.Fatalf("client A 2: %d", rec.Code)
	}
	assertPublicReadRateLimited(t, send(trusted, "10.0.0.1:1002", "203.0.113.10"), false)
	if rec := send(trusted, "10.0.0.1:1003", "203.0.113.11"); rec.Code != http.StatusOK {
		t.Fatalf("client B unaffected: %d", rec.Code)
	}

	// 同一 IPv6 /64 共用额度，不同 /64 独立。
	if rec := send(trusted, "10.0.0.1:1004", "2001:db8:1:2::1"); rec.Code != http.StatusOK {
		t.Fatalf("ipv6 /64 1: %d", rec.Code)
	}
	if rec := send(trusted, "10.0.0.1:1005", "2001:db8:1:2:ffff::99"); rec.Code != http.StatusOK {
		t.Fatalf("ipv6 /64 2: %d", rec.Code)
	}
	assertPublicReadRateLimited(t, send(trusted, "10.0.0.1:1006", "2001:db8:1:2:abcd::7"), false)
	if rec := send(trusted, "10.0.0.1:1007", "2001:db8:1:3::1"); rec.Code != http.StatusOK {
		t.Fatalf("other ipv6 /64: %d", rec.Code)
	}

	// 非法来源返回 400 invalid_source 且带 CORS。
	badSource := send(trusted, "not-an-ip", "")
	if badSource.Code != http.StatusBadRequest || !strings.Contains(badSource.Body.String(), "invalid_source") {
		t.Fatalf("invalid source: %d %s", badSource.Code, badSource.Body.String())
	}
	assertPublicReadCORSHeaders(t, badSource.Header())
}

func TestPublicReadGlobalLimitAndSourceCapacity(t *testing.T) {
	now := time.Date(2026, 12, 31, 12, 0, 0, 0, time.UTC)

	t.Run("global limit", func(t *testing.T) {
		opts := httpserver.DefaultPublicReadOptions()
		opts.SourceRequestsPerMinute = 5
		opts.GlobalRequestsPerMinute = 3
		opts.MaxSources = 10
		opts.Now = func() time.Time { return now }
		publicRead, err := httpserver.NewPublicRead(opts)
		if err != nil {
			t.Fatal(err)
		}
		router := httpserver.NewRouter(quietLogger())
		if err := httpserver.MountModels(router, newStaticModelCatalog(`{"models":[]}`), publicRead); err != nil {
			t.Fatal(err)
		}
		call := func(ip string) *httptest.ResponseRecorder {
			req := httptest.NewRequest(http.MethodGet, "/v1/models", nil)
			req.RemoteAddr = ip + ":1234"
			rec := httptest.NewRecorder()
			router.ServeHTTP(rec, req)
			return rec
		}
		if rec := call("198.51.100.1"); rec.Code != http.StatusOK {
			t.Fatalf("1: %d", rec.Code)
		}
		if rec := call("198.51.100.1"); rec.Code != http.StatusOK {
			t.Fatalf("2: %d", rec.Code)
		}
		if rec := call("198.51.100.2"); rec.Code != http.StatusOK {
			t.Fatalf("3: %d", rec.Code)
		}
		assertPublicReadRateLimited(t, call("198.51.100.3"), false)
		now = now.Add(time.Minute)
		if rec := call("198.51.100.3"); rec.Code != http.StatusOK {
			t.Fatalf("after global reset: %d", rec.Code)
		}
	})

	t.Run("source table capacity", func(t *testing.T) {
		opts := httpserver.DefaultPublicReadOptions()
		opts.SourceRequestsPerMinute = 5
		opts.GlobalRequestsPerMinute = 100
		opts.MaxSources = 2
		opts.Now = func() time.Time { return now }
		publicRead, err := httpserver.NewPublicRead(opts)
		if err != nil {
			t.Fatal(err)
		}
		router := httpserver.NewRouter(quietLogger())
		if err := httpserver.MountModels(router, newStaticModelCatalog(`{"models":[]}`), publicRead); err != nil {
			t.Fatal(err)
		}
		call := func(ip string) *httptest.ResponseRecorder {
			req := httptest.NewRequest(http.MethodGet, "/v1/models", nil)
			req.RemoteAddr = ip + ":1234"
			rec := httptest.NewRecorder()
			router.ServeHTTP(rec, req)
			return rec
		}
		if rec := call("203.0.113.1"); rec.Code != http.StatusOK {
			t.Fatalf("ip 1: %d", rec.Code)
		}
		if rec := call("203.0.113.2"); rec.Code != http.StatusOK {
			t.Fatalf("ip 2: %d", rec.Code)
		}
		assertPublicReadRateLimited(t, call("203.0.113.3"), false)
	})
}

func TestPublicReadDefaultLimitAllowsAll36LeaderboardCombinations(t *testing.T) {
	service := newReadyLeaderboardCache(t, 2)
	publicRead, err := httpserver.NewPublicRead(httpserver.DefaultPublicReadOptions())
	if err != nil {
		t.Fatal(err)
	}
	router := httpserver.NewRouter(quietLogger())
	if err := httpserver.MountLeaderboards(router, service, publicRead); err != nil {
		t.Fatal(err)
	}
	boards := []string{"overall", "usage", "cost", "cache", "success", "ttft"}
	periods := []string{"today", "yesterday", "week", "month", "year", "all"}
	count := 0
	for _, board := range boards {
		for _, period := range periods {
			req := httptest.NewRequest(http.MethodGet, "/v1/leaderboards/"+board+"/"+period, nil)
			req.RemoteAddr = "198.51.100.42:5555"
			rec := httptest.NewRecorder()
			router.ServeHTTP(rec, req)
			if rec.Code != http.StatusOK {
				t.Fatalf("%s/%s: status=%d body=%s", board, period, rec.Code, rec.Body.String())
			}
			count++
		}
	}
	if count != 36 {
		t.Fatalf("checked %d combinations, want 36", count)
	}
}

func TestPublicReadConfigurationValidation(t *testing.T) {
	for _, opts := range []httpserver.PublicReadOptions{
		{},
		{SourceRequestsPerMinute: 0, GlobalRequestsPerMinute: 10, Window: time.Minute, MaxSources: 10},
		{SourceRequestsPerMinute: 10, GlobalRequestsPerMinute: 0, Window: time.Minute, MaxSources: 10},
		{SourceRequestsPerMinute: 10, GlobalRequestsPerMinute: 10, Window: 0, MaxSources: 10},
		{SourceRequestsPerMinute: 10, GlobalRequestsPerMinute: 10, Window: time.Minute, MaxSources: 0},
	} {
		if _, err := httpserver.NewPublicRead(opts); err == nil {
			t.Fatalf("expected invalid options error for %+v", opts)
		}
	}
	router := httpserver.NewRouter(quietLogger())
	if err := httpserver.MountLeaderboards(router, newReadyLeaderboardCache(t, 1), nil); err == nil {
		t.Fatal("expected error when mounting leaderboards with nil PublicRead")
	}
	if err := httpserver.MountModels(router, newStaticModelCatalog(`{"models":[]}`), nil); err == nil {
		t.Fatal("expected error when mounting models with nil PublicRead")
	}
}
