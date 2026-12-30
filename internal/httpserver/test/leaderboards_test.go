package test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"cpa-usage-ranking/internal/cache"
	"cpa-usage-ranking/internal/httpserver"
	"cpa-usage-ranking/internal/leaderboard"
	"cpa-usage-ranking/internal/models"
	"cpa-usage-ranking/internal/statistics"
	"cpa-usage-ranking/internal/storage"
)

func TestLeaderboardAPICacheOnlyAndPublicWhitelist(t *testing.T) {
	ctx := context.Background()
	db, err := storage.Open(ctx, filepath.Join(t.TempDir(), "boards.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := storage.InitSchema(ctx, db.Writer); err != nil {
		t.Fatal(err)
	}
	_, err = db.Writer.Exec(`INSERT INTO clients(github_id,server_id,display_name,avatar_id,avatar_url,created_at_ms) VALUES(1,'550e8400-e29b-41d4-a716-446655440000','<script>plain</script>',1,'https://avatars.githubusercontent.com/u/1?v=4',0);
INSERT INTO daily_reports(day,client_id,received_at_ms) VALUES('2026-12-31',1,0);
INSERT INTO daily_stats VALUES('2026-12-31',1,0,9007199254740993,10,0,0,0,0,1,1,0,0,0,0)`)
	if err != nil {
		t.Fatal(err)
	}
	reader, err := statistics.NewReader(db.Reader, 10, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	opts := cache.DefaultOptions()
	opts.Interval = time.Hour
	opts.Now = func() time.Time { return time.Date(2027, 1, 1, 0, 0, 1, 0, time.UTC) }
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	service, err := cache.New(reader, leaderboard.Items(), opts, logger)
	if err != nil {
		t.Fatal(err)
	}
	router := httpserver.NewRouter(logger)
	publicRead, err := httpserver.NewPublicRead(httpserver.DefaultPublicReadOptions())
	if err != nil {
		t.Fatal(err)
	}
	if err := httpserver.MountLeaderboards(router, service, publicRead); err != nil {
		t.Fatal(err)
	}
	request := func(method, path string) *httptest.ResponseRecorder {
		t.Helper()
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequest(method, path, nil))
		if !strings.Contains(w.Header().Get("Content-Type"), "application/json") {
			t.Fatalf("not JSON: %s", w.Body)
		}
		return w
	}
	w := request(http.MethodGet, "/v1/leaderboards/overall/today")
	if w.Code != 503 || !strings.Contains(w.Body.String(), "leaderboard_unavailable") {
		t.Fatal(w.Code, w.Body)
	}
	assertPublicCORS := func(t *testing.T, w *httptest.ResponseRecorder) {
		t.Helper()
		if w.Header().Get("Access-Control-Allow-Origin") != "*" ||
			w.Header().Get("Access-Control-Allow-Methods") != "GET, HEAD, OPTIONS" ||
			w.Header().Get("Access-Control-Allow-Headers") != "Accept, If-None-Match, Cache-Control" ||
			w.Header().Get("Access-Control-Expose-Headers") != "ETag, Retry-After" {
			t.Fatalf("missing public CORS headers: %+v", w.Header())
		}
	}
	assertPublicCORS(t, w)
	headBeforeReady := httptest.NewRecorder()
	router.ServeHTTP(headBeforeReady, httptest.NewRequest(http.MethodHead, "/v1/leaderboards/overall/today", nil))
	if headBeforeReady.Code != 503 || headBeforeReady.Body.Len() != 0 {
		t.Fatalf("HEAD before ready: %d %q", headBeforeReady.Code, headBeforeReady.Body.String())
	}
	assertPublicCORS(t, headBeforeReady)
	opt := httptest.NewRecorder()
	optReq := httptest.NewRequest(http.MethodOptions, "/v1/leaderboards/overall/today", nil)
	optReq.Header.Set("Origin", "https://dashboard.example")
	router.ServeHTTP(opt, optReq)
	if opt.Code != http.StatusNoContent || opt.Body.Len() != 0 {
		t.Fatalf("OPTIONS leaderboard: %d %q", opt.Code, opt.Body.String())
	}
	assertPublicCORS(t, opt)
	for _, path := range []string{"/v1/leaderboards/other/today", "/v1/leaderboards/usage/2026-12-31"} {
		w = request(http.MethodGet, path)
		if w.Code != 400 || !strings.Contains(w.Body.String(), "invalid_parameter") {
			t.Fatal(path, w.Code, w.Body)
		}
	}
	if w = request(http.MethodPost, "/v1/leaderboards/usage/today"); w.Code != 405 {
		t.Fatal(w.Code, w.Body)
	}
	worker, cancel := context.WithCancel(ctx)
	done := make(chan error, 1)
	go func() { done <- service.Run(worker) }()
	defer func() { cancel(); <-done }()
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
	// 关闭整个隔离数据库后仍可读取，不允许 HTTP 回源。
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	for _, period := range []string{"today", "yesterday", "week", "month", "year", "all"} {
		for _, board := range []string{"overall", "usage", "cost", "cache", "success", "ttft"} {
			w = request(http.MethodGet, "/v1/leaderboards/"+board+"/"+period)
			if w.Code != 200 {
				t.Fatal(period, board, w.Code, w.Body)
			}
			var obj map[string]json.RawMessage
			if err := json.Unmarshal(w.Body.Bytes(), &obj); err != nil {
				t.Fatal(err)
			}
			if len(obj) != 13 ||
				obj["board"] == nil ||
				obj["period"] == nil ||
				obj["start"] == nil ||
				obj["end"] == nil ||
				obj["generated_at"] == nil ||
				obj["total"] == nil ||
				obj["total_participants"] == nil ||
				obj["offset"] == nil ||
				obj["limit"] == nil ||
				obj["has_more"] == nil ||
				obj["summary"] == nil ||
				obj["top_entries"] == nil ||
				obj["entries"] == nil {
				t.Fatal(obj)
			}
			var rows []map[string]any
			if err := json.Unmarshal(obj["entries"], &rows); err != nil || rows == nil {
				t.Fatal(err, string(obj["entries"]))
			}
			for _, row := range rows {
				fields := 7
				if board == "overall" {
					fields = 8
					details, ok := row["details"].(map[string]any)
					if !ok || len(details) != 6 || details["total_tokens"] != "9007199254740993" {
						t.Fatalf("overall cached details: %+v", row)
					}
				}
				reportingClients, ok := row["reporting_clients"].([]any)
				if !ok || len(reportingClients) != 0 || len(row) != fields || row["rank"] == nil || row["client_id"] == nil || row["display_name"] != "<script>plain</script>" || row["avatar_id"] != "1" || row["avatar_url"] != "https://avatars.githubusercontent.com/u/1?v=4" || row["metric"] == nil {
					t.Fatal(row)
				}
			}
			if period == "yesterday" && board == "usage" {
				if len(rows) != 1 || rows[0]["metric"] != "9007199254740993" || string(obj["start"]) != `"2026-12-31"` || string(obj["end"]) != `"2027-01-01"` || string(obj["generated_at"]) != `"2027-01-01T00:00:01Z"` {
					t.Fatal(obj, rows)
				}
			}
			if period == "today" && len(rows) != 0 {
				t.Fatal(rows)
			}
			if period == "all" && string(obj["end"]) != "null" {
				t.Fatal(string(obj["end"]))
			}
		}
	}
	// 附加查询参数应被忽略，不影响公开榜单读取。
	for _, path := range []string{"/v1/leaderboards/usage/yesterday?model=alpha", "/v1/leaderboards/usage/today?x=1;y=2&_t=123"} {
		w = request(http.MethodGet, path)
		if w.Code != 200 {
			t.Fatalf("extra query rejected on %s: %d %s", path, w.Code, w.Body)
		}
		assertPublicCORS(t, w)
	}
	headReady := httptest.NewRecorder()
	router.ServeHTTP(headReady, httptest.NewRequest(http.MethodHead, "/v1/leaderboards/usage/yesterday", nil))
	if headReady.Code != 200 || headReady.Body.Len() != 0 || !strings.Contains(headReady.Header().Get("Content-Type"), "application/json") {
		t.Fatalf("HEAD ready leaderboard: %d %q %+v", headReady.Code, headReady.Body.String(), headReady.Header())
	}
	assertPublicCORS(t, headReady)
}

func TestLeaderboardAPIAvatarURLNullWhenUnset(t *testing.T) {
	ctx := context.Background()
	db, err := storage.Open(ctx, filepath.Join(t.TempDir(), "boards-null-avatar.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := storage.InitSchema(ctx, db.Writer); err != nil {
		t.Fatal(err)
	}
	_, err = db.Writer.Exec(`INSERT INTO clients(github_id,server_id,display_name,avatar_id,created_at_ms) VALUES(2,'550e8400-e29b-41d4-a716-446655440000','fallback-only',5,0);
INSERT INTO daily_reports(day,client_id,received_at_ms) VALUES('2026-12-31',1,0);
INSERT INTO daily_stats VALUES('2026-12-31',1,0,100,10,0,0,0,0,1,1,0,0,0,0)`)
	if err != nil {
		t.Fatal(err)
	}
	reader, err := statistics.NewReader(db.Reader, 10, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	opts := cache.DefaultOptions()
	opts.Interval = time.Hour
	opts.Now = func() time.Time { return time.Date(2026, 12, 31, 12, 0, 0, 0, time.UTC) }
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	service, err := cache.New(reader, leaderboard.Items(), opts, logger)
	if err != nil {
		t.Fatal(err)
	}
	worker, cancel := context.WithCancel(ctx)
	done := make(chan error, 1)
	go func() { done <- service.Run(worker) }()
	defer func() { cancel(); <-done }()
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
	router := httpserver.NewRouter(logger)
	publicRead, err := httpserver.NewPublicRead(httpserver.DefaultPublicReadOptions())
	if err != nil {
		t.Fatal(err)
	}
	if err := httpserver.MountLeaderboards(router, service, publicRead); err != nil {
		t.Fatal(err)
	}
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/v1/leaderboards/usage/today", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), `"avatar_id":"5"`) || !strings.Contains(w.Body.String(), `"avatar_url":null`) {
		t.Fatalf("expected explicit null avatar_url with catalog fallback id: %s", w.Body.String())
	}
}

func TestLeaderboardAPICostBoardWithModels(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	db, err := storage.Open(ctx, filepath.Join(dir, "cost-boards.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := storage.InitSchema(ctx, db.Writer); err != nil {
		t.Fatal(err)
	}
	cat, err := models.LoadBytes([]byte(`{
		"currency":"USD",
		"price_unit":"per_million_tokens",
		"models":[
			{"model_name":"model-paid","alias":[],"prices":{"default":{"input":"5","output":"25","cache_read":"0.5","cache_write":"6.25"}}},
			{"model_name":"free-flash","alias":[],"prices":{"default":{"input":"0","output":"0","cache_read":"0","cache_write":null}}}
		]
	}`))
	if err != nil {
		t.Fatal(err)
	}
	reg, err := models.Register(ctx, db.Writer, cat)
	if err != nil {
		t.Fatal(err)
	}
	paidID, _ := reg.CanonicalID("model-paid")
	freeID, _ := reg.CanonicalID("free-flash")
	// Seat 1 (model-paid): uncached=400k*5 + cr=500k*0.5 + cw=100k*6.25 + out=200k*25 = 2.00 + 0.25 + 0.625 + 5.00 = $7.875 -> "7.88"
	// Seat 2 (free-flash): $0 -> excluded from cost board
	_, err = db.Writer.Exec(`INSERT INTO clients(id,github_id,server_id,display_name,avatar_id,created_at_ms) VALUES
		(1,1,'550e8400-e29b-41d4-a716-446655440000','PaidUser',1,0),
		(2,2,'550e8400-e29b-41d4-a716-446655440001','FreeUser',2,0);
	INSERT INTO daily_reports(day,client_id,received_at_ms) VALUES('2026-12-31',1,0),('2026-12-31',2,0);
	INSERT INTO daily_stats VALUES
		('2026-12-31',1,0,1200000,1000000,200000,500000,100000,50000,10,10,0,0,0,0),
		('2026-12-31',1,?,1200000,1000000,200000,500000,100000,50000,10,10,0,0,0,0),
		('2026-12-31',2,0,5000000,4000000,1000000,0,0,0,10,10,0,0,0,0),
		('2026-12-31',2,?,5000000,4000000,1000000,0,0,0,10,10,0,0,0,0)`, paidID, freeID)
	if err != nil {
		t.Fatal(err)
	}
	reader, err := statistics.NewReader(db.Reader, 10, time.Second)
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
	defer func() { cancel(); <-done }()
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
	router := httpserver.NewRouter(logger)
	publicRead, err := httpserver.NewPublicRead(httpserver.DefaultPublicReadOptions())
	if err != nil {
		t.Fatal(err)
	}
	if err := httpserver.MountLeaderboards(router, service, publicRead); err != nil {
		t.Fatal(err)
	}
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/v1/leaderboards/cost/today", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
	}
	var payload struct {
		Board   string              `json:"board"`
		Period  string              `json:"period"`
		Entries []leaderboard.Entry `json:"entries"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if payload.Board != "cost" || payload.Period != "today" || len(payload.Entries) != 1 {
		t.Fatalf("unexpected cost payload: %+v", payload)
	}
	if payload.Entries[0].ClientID != "1" || payload.Entries[0].Rank != 1 || payload.Entries[0].Metric != "7.88" || payload.Entries[0].Details != nil {
		t.Fatalf("unexpected cost entry: %+v", payload.Entries[0])
	}
}
