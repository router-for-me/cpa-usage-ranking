package test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"cpa-usage-ranking/internal/models"
)

func writeCatalogFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestCleanupTempFilesOnlyRemovesModelWriteLeftovers(t *testing.T) {
	dir := t.TempDir()
	path := func(name string) string { return filepath.Join(dir, name) }
	db, config := path(".models-1.tmp"), path(".models-2.tmp")
	keep := []string{db, config, path("models.json"), path(".models-backup.tmp"), path("other.tmp")}
	for _, file := range keep {
		writeCatalogFile(t, file, "keep")
	}
	if err := os.Mkdir(path(".models-3.tmp"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("models.json", path(".models-4.tmp")); err != nil {
		t.Fatal(err)
	}
	writeCatalogFile(t, path(".models-123456789.tmp"), "partial")
	for range 2 {
		if err := models.CleanupTempFiles(db, config); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := os.Lstat(path(".models-123456789.tmp")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("leftover not removed: %v", err)
	}
	for _, file := range append(keep, path(".models-3.tmp"), path(".models-4.tmp")) {
		if _, err := os.Lstat(file); err != nil {
			t.Fatal(err)
		}
	}
}

func TestValidateRemoteURLAndPersistPath(t *testing.T) {
	for _, valid := range []string{
		"https://raw.githubusercontent.com/router-for-me/cpa-usage-ranking/main/config/models.json",
		"https://example.com:8443/models.json?v=1",
		"http://127.0.0.1:8080/models.json",
		"http://localhost/models.json",
		"http://LOCALHOST:9000/models.json",
		"http://[::1]:8080/models.json",
	} {
		if err := models.ValidateRemoteURL(valid); err != nil {
			t.Fatalf("expected valid URL %q, got %v", valid, err)
		}
	}
	for _, invalid := range []string{
		"",
		" https://example.com/models.json",
		"https://example.com/models.json ",
		"http://example.com/models.json",
		"http://127.0.0.2/models.json",
		"http://0.0.0.0/models.json",
		"ftp://example.com/models.json",
		"file:///etc/passwd",
		"https://user:pass@example.com/models.json",
		"https://user@example.com/models.json",
		"https://example.com/models.json#frag",
		"https://example.com/models.json#",
		"https:///models.json",
		"https://example.com:/models.json",
		"https://example.com:0/models.json",
		"https:opaque",
		"https://example.com/a\nb",
	} {
		if err := models.ValidateRemoteURL(invalid); err == nil {
			t.Fatalf("expected invalid URL %q to be rejected", invalid)
		}
	}

	if got := models.PersistPath("/data/ranking.db"); got != "/data/models.json" {
		t.Fatalf("PersistPath(/data/ranking.db) = %q", got)
	}
	if got := models.PersistPath("data/ranking.db"); got != filepath.Join("data", "models.json") {
		t.Fatalf("PersistPath(data/ranking.db) = %q", got)
	}
	if got := models.PersistPath(""); got != "" {
		t.Fatalf("PersistPath empty = %q", got)
	}
	if got := models.PersistPath(":memory:"); got != "" {
		t.Fatalf("PersistPath :memory: = %q", got)
	}
}

func TestManagerStartupSeedPersistenceAndFallback(t *testing.T) {
	ctx := context.Background()
	seedContent := catalogJSON(item("seed-model", []string{"s1"}, `{}`))
	persistedContent := catalogJSON(item("persisted-model", []string{"p1"}, `{}`), item("second-model", []string{}, `{}`))

	t.Run("prefers valid persisted catalog over seed", func(t *testing.T) {
		dir := t.TempDir()
		db := openModelDB(t, filepath.Join(dir, "data", "ranking.db"))
		seedPath := filepath.Join(dir, "config", "models.json")
		persistPath := models.PersistPath(filepath.Join(dir, "data", "ranking.db"))
		writeCatalogFile(t, seedPath, seedContent)
		writeCatalogFile(t, persistPath, persistedContent)

		now := time.Date(2026, 11, 30, 8, 0, 0, 0, time.UTC)
		mgr, err := models.NewManager(ctx, db.Writer, models.ManagerOptions{
			SeedPath:    seedPath,
			PersistPath: persistPath,
			Now:         func() time.Time { return now },
		})
		if err != nil {
			t.Fatal(err)
		}
		defer mgr.Close()

		snap := mgr.Snapshot()
		if snap.ModelCount != 2 || string(snap.JSON) != persistedContent || !snap.UpdatedAt.Equal(now) {
			t.Fatalf("unexpected snapshot: count=%d updated=%v json=%q", snap.ModelCount, snap.UpdatedAt, string(snap.JSON))
		}
		wantSum := sha256.Sum256([]byte(persistedContent))
		if snap.Digest != wantSum || snap.ETag != `"`+hex.EncodeToString(wantSum[:])+`"` {
			t.Fatalf("unexpected digest/etag: %q", snap.ETag)
		}
		if _, ok := mgr.Registry().CanonicalID("persisted-model"); !ok {
			t.Fatal("persisted model not registered")
		}
		if _, ok := mgr.Registry().CanonicalID("seed-model"); ok {
			t.Fatal("seed model should not be active when persisted catalog took precedence")
		}
	})

	t.Run("invalid seed fails startup even when valid persisted catalog exists", func(t *testing.T) {
		dir := t.TempDir()
		db := openModelDB(t, filepath.Join(dir, "data", "ranking.db"))
		seedPath := filepath.Join(dir, "config", "models.json")
		persistPath := models.PersistPath(filepath.Join(dir, "data", "ranking.db"))
		writeCatalogFile(t, seedPath, "{broken")
		writeCatalogFile(t, persistPath, persistedContent)

		if _, err := models.NewManager(ctx, db.Writer, models.ManagerOptions{
			SeedPath:    seedPath,
			PersistPath: persistPath,
		}); err == nil {
			t.Fatal("invalid seed was accepted")
		}
	})

	t.Run("corrupt persisted catalog logs warn and falls back to seed", func(t *testing.T) {
		dir := t.TempDir()
		db := openModelDB(t, filepath.Join(dir, "data", "ranking.db"))
		seedPath := filepath.Join(dir, "config", "models.json")
		persistPath := models.PersistPath(filepath.Join(dir, "data", "ranking.db"))
		writeCatalogFile(t, seedPath, seedContent)
		writeCatalogFile(t, persistPath, "not-valid-json")

		var logs bytes.Buffer
		logger := slog.New(slog.NewJSONHandler(&logs, nil))
		mgr, err := models.NewManager(ctx, db.Writer, models.ManagerOptions{
			SeedPath:    seedPath,
			PersistPath: persistPath,
			Logger:      logger,
		})
		if err != nil {
			t.Fatal(err)
		}
		defer mgr.Close()

		if mgr.Snapshot().ModelCount != 1 || string(mgr.Snapshot().JSON) != seedContent {
			t.Fatalf("did not fall back to seed: %q", string(mgr.Snapshot().JSON))
		}
		if !strings.Contains(logs.String(), `"level":"WARN"`) {
			t.Fatalf("expected WARN log on corrupt persisted file, got %q", logs.String())
		}
	})

	t.Run("same clean path skips duplicate persist lookup", func(t *testing.T) {
		dir := t.TempDir()
		db := openModelDB(t, filepath.Join(dir, "data", "ranking.db"))
		sharedPath := filepath.Join(dir, "data", "models.json")
		writeCatalogFile(t, sharedPath, seedContent)

		var logs bytes.Buffer
		mgr, err := models.NewManager(ctx, db.Writer, models.ManagerOptions{
			SeedPath:    sharedPath,
			PersistPath: sharedPath,
			Logger:      slog.New(slog.NewJSONHandler(&logs, nil)),
		})
		if err != nil {
			t.Fatal(err)
		}
		defer mgr.Close()

		if mgr.Snapshot().ModelCount != 1 || logs.Len() != 0 {
			t.Fatalf("unexpected same-path init: count=%d logs=%q", mgr.Snapshot().ModelCount, logs.String())
		}
	})

	t.Run("rejects persist path colliding with sqlite main database", func(t *testing.T) {
		dir := t.TempDir()
		dbPath := filepath.Join(dir, "data", "models.json")
		if !models.ConflictsWithPersistPath(dbPath) {
			t.Fatalf("expected ConflictsWithPersistPath(%q) = true", dbPath)
		}
		db := openModelDB(t, dbPath)
		seedPath := filepath.Join(dir, "config", "models.json")
		writeCatalogFile(t, seedPath, seedContent)

		if _, err := models.NewManager(ctx, db.Writer, models.ManagerOptions{
			SeedPath:    seedPath,
			PersistPath: models.PersistPath(dbPath),
		}); err == nil || !strings.Contains(err.Error(), "conflicts with sqlite database") {
			t.Fatalf("expected sqlite collision rejection, got %v", err)
		}
	})
}

func TestManagerRefreshPersistETagAndErrors(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	db := openModelDB(t, filepath.Join(dir, "data", "ranking.db"))
	seedPath := filepath.Join(dir, "config", "models.json")
	persistPath := models.PersistPath(filepath.Join(dir, "data", "ranking.db"))

	v1 := catalogJSON(item("alpha", []string{"a1"}, `{}`))
	v2 := catalogJSON(item("alpha", []string{"a1", "a2"}, `{}`), item("beta", []string{"b1"}, `{}`))
	writeCatalogFile(t, seedPath, v1)

	var mu sync.Mutex
	body := v1
	etag := `"upstream-v1"`
	status := http.StatusOK
	var seenIfNoneMatch []string

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		inm := r.Header.Get("If-None-Match")
		seenIfNoneMatch = append(seenIfNoneMatch, inm)
		curStatus, curBody, curETag := status, body, etag
		mu.Unlock()

		if curStatus != http.StatusOK {
			w.WriteHeader(curStatus)
			return
		}
		if curETag != "" && inm == curETag {
			w.Header().Set("ETag", curETag)
			w.WriteHeader(http.StatusNotModified)
			return
		}
		if curETag != "" {
			w.Header().Set("ETag", curETag)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, curBody)
	}))
	defer upstream.Close()

	clock := time.Date(2026, 11, 30, 9, 0, 0, 0, time.UTC)
	var registerCalls atomic.Int32
	mgr, err := models.NewManager(ctx, db.Writer, models.ManagerOptions{
		SeedPath:        seedPath,
		PersistPath:     persistPath,
		RemoteURL:       upstream.URL + "/models.json",
		RefreshInterval: 30 * time.Minute,
		MaxBytes:        1024,
		Now:             func() time.Time { return clock },
		Register: func(regCtx context.Context, cat *models.Catalog) (*models.Registry, error) {
			registerCalls.Add(1)
			return models.Register(regCtx, db.Writer, cat)
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer mgr.Close()

	alphaID, ok := mgr.Registry().CanonicalID("alpha")
	if !ok {
		t.Fatal("missing alpha")
	}

	// 1. 远端返回 200 且内容摘要与种子一致，但 /data/models.json 尚不存在时顺手原子落盘。
	res, err := mgr.Refresh(ctx)
	if err != nil || res.Updated || res.ModelCount != 1 || !res.UpdatedAt.Equal(clock) {
		t.Fatalf("first matching refresh: res=%+v err=%v", res, err)
	}
	if registerCalls.Load() != 0 {
		t.Fatalf("matching digest should not re-register SQLite, got %d calls", registerCalls.Load())
	}
	diskBytes, err := os.ReadFile(persistPath)
	if err != nil || string(diskBytes) != v1 {
		t.Fatalf("persist file not written on matching 200: err=%v body=%q", err, string(diskBytes))
	}

	// 2. 再次拉取携带上游 ETag，返回 304 Not Modified。
	clock = clock.Add(5 * time.Minute)
	res, err = mgr.Refresh(ctx)
	if err != nil || res.Updated || !res.UpdatedAt.Equal(time.Date(2026, 11, 30, 9, 0, 0, 0, time.UTC)) {
		t.Fatalf("304 refresh: res=%+v err=%v", res, err)
	}
	mu.Lock()
	lastINM := seenIfNoneMatch[len(seenIfNoneMatch)-1]
	mu.Unlock()
	if lastINM != `"upstream-v1"` {
		t.Fatalf("expected If-None-Match %q, got %q", `"upstream-v1"`, lastINM)
	}

	// 3. 上游升级到 v2：校验 -> 单事务注册 -> 原子覆盖 /data/models.json -> 无锁切换内存快照。
	mu.Lock()
	body = v2
	etag = `"upstream-v2"`
	mu.Unlock()
	clock = clock.Add(5 * time.Minute)
	res, err = mgr.Refresh(ctx)
	if err != nil || !res.Updated || res.ModelCount != 2 || !res.UpdatedAt.Equal(clock) {
		t.Fatalf("v2 refresh: res=%+v err=%v", res, err)
	}
	if registerCalls.Load() != 1 {
		t.Fatalf("expected 1 runtime register call, got %d", registerCalls.Load())
	}
	if gotAlpha, ok := mgr.Registry().CanonicalID("alpha"); !ok || gotAlpha != alphaID {
		t.Fatalf("alpha ID changed across refresh: got %d want %d", gotAlpha, alphaID)
	}
	if betaID, ok := mgr.Registry().CanonicalID("beta"); !ok || betaID <= 0 {
		t.Fatalf("beta not registered: %d %v", betaID, ok)
	}
	diskBytes, err = os.ReadFile(persistPath)
	if err != nil || string(diskBytes) != v2 {
		t.Fatalf("persist file not updated to v2: err=%v", err)
	}

	// 4. 上游返回非 200、非法内容或超长正文时返回明确错误，绝不污染当前生效目录或 ETag。
	mu.Lock()
	status = http.StatusInternalServerError
	mu.Unlock()
	if _, err := mgr.Refresh(ctx); !errors.Is(err, models.ErrUpstreamUnavailable) {
		t.Fatalf("expected ErrUpstreamUnavailable on 500, got %v", err)
	}

	mu.Lock()
	status = http.StatusOK
	body = `{"models": null}`
	etag = `"upstream-bad"`
	mu.Unlock()
	if _, err := mgr.Refresh(ctx); !errors.Is(err, models.ErrUpstreamInvalid) {
		t.Fatalf("expected ErrUpstreamInvalid on invalid JSON, got %v", err)
	}

	mu.Lock()
	body = `{"currency":"USD","price_unit":"per_million_tokens","models":[]}`
	etag = `"upstream-empty"`
	mu.Unlock()
	if _, err := mgr.Refresh(ctx); !errors.Is(err, models.ErrUpstreamInvalid) {
		t.Fatalf("expected ErrUpstreamInvalid on empty models array, got %v", err)
	}

	mu.Lock()
	body = strings.Repeat(" ", 2048)
	etag = `"upstream-huge"`
	mu.Unlock()
	if _, err := mgr.Refresh(ctx); !errors.Is(err, models.ErrUpstreamInvalid) {
		t.Fatalf("expected ErrUpstreamInvalid on oversized body, got %v", err)
	}

	// 验证当前快照和磁盘仍为完整 v2，且下一次请求仍发送旧有效 ETag（未被失败响应覆盖）。
	if mgr.Snapshot().ModelCount != 2 || string(mgr.Snapshot().JSON) != v2 {
		t.Fatal("failed refreshes polluted active snapshot")
	}
	mu.Lock()
	body = v2
	etag = `"upstream-v2"`
	mu.Unlock()
	if res, err := mgr.Refresh(ctx); err != nil || res.Updated {
		t.Fatalf("expected clean 304 after failed attempts, got res=%+v err=%v", res, err)
	}
	mu.Lock()
	lastINM = seenIfNoneMatch[len(seenIfNoneMatch)-1]
	mu.Unlock()
	if lastINM != `"upstream-v2"` {
		t.Fatalf("failed refresh corrupted remote ETag: sent %q", lastINM)
	}
}

func TestManagerDisabledRefreshAndDisallowedRedirect(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	db := openModelDB(t, filepath.Join(dir, "ranking.db"))
	seedPath := filepath.Join(dir, "models.json")
	writeCatalogFile(t, seedPath, catalogJSON(item("alpha", nil, `{}`)))

	disabled, err := models.NewManager(ctx, db.Writer, models.ManagerOptions{SeedPath: seedPath})
	if err != nil {
		t.Fatal(err)
	}
	defer disabled.Close()
	if disabled.RefreshEnabled() {
		t.Fatal("expected RefreshEnabled=false when RemoteURL is empty")
	}
	if _, err := disabled.Refresh(ctx); !errors.Is(err, models.ErrRefreshDisabled) {
		t.Fatalf("expected ErrRefreshDisabled, got %v", err)
	}

	// 禁止重定向到非白名单地址（如非回环 HTTP 或 HTTPS->HTTP 降级）。
	redirector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "http://example.com/models.json", http.StatusFound)
	}))
	defer redirector.Close()

	mgr, err := models.NewManager(ctx, db.Writer, models.ManagerOptions{
		SeedPath:  seedPath,
		RemoteURL: redirector.URL + "/models.json",
	})
	if err != nil {
		t.Fatal(err)
	}
	defer mgr.Close()
	if _, err := mgr.Refresh(ctx); !errors.Is(err, models.ErrUpstreamUnavailable) {
		t.Fatalf("expected redirect rejection as ErrUpstreamUnavailable, got %v", err)
	}

	// HTTPS -> 本地回环 HTTP 跨协议降级重定向同样必须拒绝。
	httpsMgr, err := models.NewManager(ctx, db.Writer, models.ManagerOptions{
		SeedPath:  seedPath,
		RemoteURL: "https://models.example.test/models.json",
		Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
			if req.URL.Scheme == "https" {
				return &http.Response{
					StatusCode: http.StatusFound,
					Header:     http.Header{"Location": []string{"http://127.0.0.1:8080/internal"}},
					Body:       io.NopCloser(strings.NewReader("")),
					Request:    req,
				}, nil
			}
			t.Fatalf("cross-scheme redirect reached target %s", req.URL.String())
			return nil, errors.New("unreachable")
		}),
	})
	if err != nil {
		t.Fatal(err)
	}
	defer httpsMgr.Close()
	if _, err := httpsMgr.Refresh(ctx); !errors.Is(err, models.ErrUpstreamUnavailable) {
		t.Fatalf("expected https->http redirect rejection, got %v", err)
	}

	// 回环 HTTP -> HTTPS -> 回环 HTTP 链式重定向同样必须拦截中间 HTTPS 降级。
	chainMgr, err := models.NewManager(ctx, db.Writer, models.ManagerOptions{
		SeedPath:  seedPath,
		RemoteURL: "http://127.0.0.1:8080/start",
		Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
			switch req.URL.String() {
			case "http://127.0.0.1:8080/start":
				return &http.Response{
					StatusCode: http.StatusFound,
					Header:     http.Header{"Location": []string{"https://models.example.test/mid"}},
					Body:       io.NopCloser(strings.NewReader("")),
					Request:    req,
				}, nil
			case "https://models.example.test/mid":
				return &http.Response{
					StatusCode: http.StatusFound,
					Header:     http.Header{"Location": []string{"http://127.0.0.1:8080/internal"}},
					Body:       io.NopCloser(strings.NewReader("")),
					Request:    req,
				}, nil
			default:
				t.Fatalf("chained https->http redirect reached target %s", req.URL.String())
				return nil, errors.New("unreachable")
			}
		}),
	})
	if err != nil {
		t.Fatal(err)
	}
	defer chainMgr.Close()
	if _, err := chainMgr.Refresh(ctx); !errors.Is(err, models.ErrUpstreamUnavailable) {
		t.Fatalf("expected chained https->http redirect rejection, got %v", err)
	}

	// 跨域 HTTPS 重定向不得泄漏带查询签名的 Referer，且连接错误日志不得包含查询参数。
	var redirectedReferer string
	refererMgr, err := models.NewManager(ctx, db.Writer, models.ManagerOptions{
		SeedPath:  seedPath,
		RemoteURL: "https://gateway.example.test/models.json?sig=secret-query-token-123",
		Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
			if req.URL.Host == "gateway.example.test" {
				return &http.Response{
					StatusCode: http.StatusFound,
					Header:     http.Header{"Location": []string{"https://cdn.example.net/models.json"}},
					Body:       io.NopCloser(strings.NewReader("")),
					Request:    req,
				}, nil
			}
			redirectedReferer = req.Header.Get("Referer")
			return &http.Response{
				StatusCode: http.StatusOK,
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Body:       io.NopCloser(strings.NewReader(catalogJSON(item("alpha", nil, `{}`), item("beta", nil, `{}`)))),
				Request:    req,
			}, nil
		}),
	})
	if err != nil {
		t.Fatal(err)
	}
	defer refererMgr.Close()
	if res, err := refererMgr.Refresh(ctx); err != nil || !res.Updated || res.ModelCount != 2 {
		t.Fatalf("expected cross-origin https redirect to succeed, got res=%+v err=%v", res, err)
	}
	if redirectedReferer != "" {
		t.Fatalf("expected Referer to be stripped on redirect, got %q", redirectedReferer)
	}

	var warnLogs bytes.Buffer
	redactedMgr, err := models.NewManager(ctx, db.Writer, models.ManagerOptions{
		SeedPath:        seedPath,
		RemoteURL:       "https://gateway.example.test/models.json?sig=secret-query-token-123",
		RefreshInterval: 50 * time.Millisecond,
		Logger:          slog.New(slog.NewJSONHandler(&warnLogs, nil)),
		Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
			return nil, errors.New("dial tcp: simulated failure")
		}),
	})
	if err != nil {
		t.Fatal(err)
	}
	defer redactedMgr.Close()
	_, refreshErr := redactedMgr.Refresh(ctx)
	if !errors.Is(refreshErr, models.ErrUpstreamUnavailable) {
		t.Fatalf("expected ErrUpstreamUnavailable, got %v", refreshErr)
	}
	if strings.Contains(refreshErr.Error(), "secret-query-token-123") || strings.Contains(refreshErr.Error(), "sig=") {
		t.Fatalf("refresh error leaked query credentials: %v", refreshErr)
	}
	if !strings.Contains(refreshErr.Error(), "https://gateway.example.test/models.json") {
		t.Fatalf("expected sanitized host/path in error, got %v", refreshErr)
	}
	runCtx, cancelRun := context.WithTimeout(ctx, 25*time.Millisecond)
	redactedMgr.Run(runCtx)
	cancelRun()
	if strings.Contains(warnLogs.String(), "secret-query-token-123") || strings.Contains(warnLogs.String(), "sig=") {
		t.Fatalf("background log leaked query credentials: %s", warnLogs.String())
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func TestManagerSingleflightAndCallerCancellationIsolation(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	db := openModelDB(t, filepath.Join(dir, "ranking.db"))
	seedPath := filepath.Join(dir, "seed.json")
	writeCatalogFile(t, seedPath, catalogJSON(item("alpha", nil, `{}`)))

	v2 := catalogJSON(item("alpha", nil, `{}`), item("gamma", nil, `{}`))
	started := make(chan struct{})
	release := make(chan struct{})
	var upstreamHits atomic.Int32

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if upstreamHits.Add(1) == 1 {
			close(started)
		}
		<-release
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, v2)
	}))
	defer upstream.Close()

	mgr, err := models.NewManager(ctx, db.Writer, models.ManagerOptions{
		SeedPath:    seedPath,
		PersistPath: filepath.Join(dir, "persisted.json"),
		RemoteURL:   upstream.URL + "/models.json",
	})
	if err != nil {
		t.Fatal(err)
	}
	defer mgr.Close()

	ctxA, cancelA := context.WithCancel(ctx)
	errA := make(chan error, 1)
	go func() {
		_, err := mgr.Refresh(ctxA)
		errA <- err
	}()
	<-started

	// 第二个并发调用方加入同一飞行请求。
	type outcome struct {
		res models.RefreshResult
		err error
	}
	outB := make(chan outcome, 1)
	go func() {
		res, err := mgr.Refresh(ctx)
		outB <- outcome{res, err}
	}()
	// 略等调用方 B 进入共享等待后取消 A，不应中断上游拉取。
	time.Sleep(20 * time.Millisecond)
	cancelA()

	select {
	case err := <-errA:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("caller A expected context.Canceled, got %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("caller A did not return promptly on cancel")
	}

	close(release)
	select {
	case got := <-outB:
		if got.err != nil || !got.res.Updated || got.res.ModelCount != 2 {
			t.Fatalf("caller B failed after caller A cancelled: %+v", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("caller B did not finish")
	}
	if upstreamHits.Load() != 1 {
		t.Fatalf("singleflight did not coalesce requests: hits=%d", upstreamHits.Load())
	}
}

func TestManagerRunInitialPullBackoffAndSteadyPolling(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	db := openModelDB(t, filepath.Join(dir, "ranking.db"))
	seedPath := filepath.Join(dir, "seed.json")
	writeCatalogFile(t, seedPath, catalogJSON(item("alpha", nil, `{}`)))

	v2 := catalogJSON(item("alpha", nil, `{}`), item("delta", nil, `{}`))
	var attempts atomic.Int32
	doneCh := make(chan struct{})
	var closeOnce sync.Once

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := attempts.Add(1)
		if n <= 2 {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		if n >= 4 {
			closeOnce.Do(func() { close(doneCh) })
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("ETag", `"v2"`)
		_, _ = io.WriteString(w, v2)
	}))
	defer upstream.Close()

	mgr, err := models.NewManager(ctx, db.Writer, models.ManagerOptions{
		SeedPath:        seedPath,
		PersistPath:     filepath.Join(dir, "persisted.json"),
		RemoteURL:       upstream.URL + "/models.json",
		RefreshInterval: 40 * time.Millisecond,
		InitialBackoffs: []time.Duration{15 * time.Millisecond, 25 * time.Millisecond},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer mgr.Close()

	runCtx, cancel := context.WithCancel(ctx)
	runDone := make(chan struct{})
	go func() {
		defer close(runDone)
		mgr.Run(runCtx)
	}()

	select {
	case <-doneCh:
	case <-time.After(3 * time.Second):
		t.Fatalf("background Run did not complete initial retries and steady poll; attempts=%d", attempts.Load())
	}
	cancel()
	select {
	case <-runDone:
	case <-time.After(2 * time.Second):
		t.Fatal("Run did not exit on cancel")
	}
	if mgr.Snapshot().ModelCount != 2 {
		t.Fatalf("expected updated catalog after backoff recovery, got %d", mgr.Snapshot().ModelCount)
	}
	if _, ok := mgr.Registry().CanonicalID("delta"); !ok {
		t.Fatal("delta model missing after background refresh")
	}

	// RefreshInterval == 0 时 Run 立即返回且不发起请求，但手动 Refresh 依然可用。
	var zeroHits atomic.Int32
	zeroServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		zeroHits.Add(1)
		_, _ = io.WriteString(w, v2)
	}))
	defer zeroServer.Close()

	manualOnly, err := models.NewManager(ctx, db.Writer, models.ManagerOptions{
		SeedPath:        seedPath,
		RemoteURL:       zeroServer.URL + "/models.json",
		RefreshInterval: 0,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer manualOnly.Close()

	manualOnly.Run(ctx)
	if zeroHits.Load() != 0 {
		t.Fatalf("interval=0 should not poll in Run, got %d hits", zeroHits.Load())
	}
	if !manualOnly.RefreshEnabled() {
		t.Fatal("manual refresh should remain enabled when interval=0")
	}
	res, err := manualOnly.Refresh(ctx)
	if err != nil || !res.Updated || res.ModelCount != 2 {
		t.Fatalf("manual refresh with interval=0 failed: res=%+v err=%v", res, err)
	}
	if zeroHits.Load() != 1 {
		t.Fatalf("expected 1 manual hit, got %d", zeroHits.Load())
	}
}

func TestManagerConcurrentReadsDuringHotSwap(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	db := openModelDB(t, filepath.Join(dir, "ranking.db"))
	seedPath := filepath.Join(dir, "seed.json")
	writeCatalogFile(t, seedPath, catalogJSON(item("alpha", nil, `{}`)))

	var version atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		v := version.Add(1)
		_, _ = io.WriteString(w, catalogJSON(item("alpha", nil, `{}`), item(fmt.Sprintf("model-%d", v), nil, `{}`)))
	}))
	defer upstream.Close()

	mgr, err := models.NewManager(ctx, db.Writer, models.ManagerOptions{
		SeedPath:    seedPath,
		PersistPath: filepath.Join(dir, "persisted.json"),
		RemoteURL:   upstream.URL + "/models.json",
	})
	if err != nil {
		t.Fatal(err)
	}
	defer mgr.Close()

	stop := make(chan struct{})
	var readers sync.WaitGroup
	for range 4 {
		readers.Add(1)
		go func() {
			defer readers.Done()
			for {
				select {
				case <-stop:
					return
				default:
					snap := mgr.Snapshot()
					reg := mgr.Registry()
					if snap.Registry == nil || reg == nil || len(snap.JSON) == 0 || snap.ETag == "" {
						t.Error("observed incomplete snapshot during swap")
						return
					}
					if _, ok := reg.CanonicalID("alpha"); !ok {
						t.Error("alpha disappeared during swap")
						return
					}
				}
			}
		}()
	}

	for range 5 {
		if _, err := mgr.Refresh(ctx); err != nil {
			t.Fatal(err)
		}
	}
	close(stop)
	readers.Wait()
}
