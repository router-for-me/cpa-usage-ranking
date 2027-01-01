package test

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"cpa-usage-ranking/internal/httpserver"
	"cpa-usage-ranking/internal/insights"
	"cpa-usage-ranking/internal/models"
	"cpa-usage-ranking/internal/storage"
)

type staticInsightsSource struct {
	mu   sync.RWMutex
	snap *insights.Snapshot
	err  error
}

func (s *staticInsightsSource) Current() (*insights.Snapshot, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.err != nil {
		return nil, s.err
	}
	if s.snap == nil {
		return nil, insights.ErrUnavailable
	}
	return s.snap, nil
}

func (s *staticInsightsSource) set(snap *insights.Snapshot, err error) {
	s.mu.Lock()
	s.snap = snap
	s.err = err
	s.mu.Unlock()
}

func seedInsightsFixture(t *testing.T, modelCount int) (*storage.DB, *models.Registry, *insights.Snapshot) {
	t.Helper()
	ctx := context.Background()
	db, err := storage.Open(ctx, filepath.Join(t.TempDir(), "http-insights.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	if err := storage.InitSchema(ctx, db.Writer); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer.Exec(`UPDATE insights_state SET since_day = '2026-11-29' WHERE id = 1`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer.Exec(`INSERT OR REPLACE INTO report_window(id, closed_before_day) VALUES(1, '2026-12-01')`); err != nil {
		t.Fatal(err)
	}

	var b strings.Builder
	b.WriteString(`{"currency":"USD","price_unit":"per_million_tokens","models":[`)
	b.WriteString(`{"model_name":"model-alpha","alias":["model-alpha-alias"],"prices":{"default":{"input":"5","output":"25","cache_read":"0.5","cache_write":"6.25"}}},`)
	b.WriteString(`{"model_name":"model-nocache","alias":["model-nocache-dated"],"prices":{"default":{"input":"30","output":"180","cache_read":null,"cache_write":null}}}`)
	for i := 0; i < modelCount; i++ {
		fmt.Fprintf(&b, `,{"model_name":"extra-model-%03d","alias":[],"prices":{"default":{"input":"1","output":"2","cache_read":"0.1","cache_write":null}}}`, i)
	}
	b.WriteString(`]}`)

	cat, err := models.LoadBytes([]byte(b.String()))
	if err != nil {
		t.Fatal(err)
	}
	reg, err := models.Register(ctx, db.Writer, cat)
	if err != nil {
		t.Fatal(err)
	}

	alphaID, _ := reg.CanonicalID("model-alpha")
	proID, _ := reg.CanonicalID("model-nocache")

	insertModelDaily := func(day string, modelID, total, inp, out, cr, req, suc int64) {
		if _, err := db.Writer.Exec(`INSERT INTO model_daily_stats(
			day,model_id,seat_count,user_count,
			total_tokens,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,reasoning_tokens,
			request_count,success_count,ttft_sum_ms,ttft_samples,latency_sum_ms,latency_samples
		) VALUES(?,?,3,2,?,?,?,?,0,100,?,?,1200.5,?,5000.25,?)`,
			day, modelID, total, inp, out, cr, req, suc, suc, suc,
		); err != nil {
			t.Fatal(err)
		}
	}

	// 2026-11-30 已汇总：写入 model-alpha、model-nocache 及可选的 extra 模型。
	var sumTotal, sumInp, sumOut, sumCR, sumReq, sumSuc int64
	addDay := func(id, total, inp, out, cr, req, suc int64) {
		insertModelDaily("2026-11-30", id, total, inp, out, cr, req, suc)
		sumTotal += total
		sumInp += inp
		sumOut += out
		sumCR += cr
		sumReq += req
		sumSuc += suc
	}
	addDay(alphaID, 1_500_000, 1_000_000, 500_000, 600_000, 50, 49)
	addDay(proID, 1_100_000, 1_000_000, 100_000, 400_000, 20, 20)
	for i := 0; i < modelCount; i++ {
		id, _ := reg.CanonicalID(fmt.Sprintf("extra-model-%03d", i))
		addDay(id, int64(10_000+i), 6_000, int64(4_000+i), 1_000, 5, 5)
	}
	insertModelDaily("2026-11-30", 0, sumTotal, sumInp, sumOut, sumCR, sumReq, sumSuc)

	// 2026-12-02（今天）未汇总明细。
	if _, err := db.Writer.Exec(`INSERT INTO clients(id,github_id,server_id,display_name,avatar_id,created_at_ms) VALUES(1,1001,'550e8400-e29b-41d4-a716-446655440001','seat-1',1,0)`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer.Exec(`INSERT INTO daily_reports(day,client_id,received_at_ms) VALUES('2026-12-02',1,0)`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer.Exec(`INSERT INTO daily_stats VALUES
		('2026-12-02',1,0,300000,200000,100000,50000,0,10000,10,10,1000,10,4000,10),
		('2026-12-02',1,?,300000,200000,100000,50000,0,10000,10,10,1000,10,4000,10)`, alphaID); err != nil {
		t.Fatal(err)
	}

	snap, err := insights.ReadSnapshot(ctx, db.Reader, reg, time.Date(2026, 12, 2, 12, 0, 0, 0, time.UTC))
	if err != nil {
		t.Fatal(err)
	}
	return db, reg, snap
}

func assertNoInsightsHeadcountKeys(t *testing.T, body []byte) {
	t.Helper()
	var decoded any
	if err := json.Unmarshal(body, &decoded); err != nil {
		t.Fatalf("invalid JSON: %v", err)
	}
	forbidden := map[string]bool{
		"seat_count": true, "user_count": true, "seats": true, "users": true,
		"client_count": true, "clients": true, "registrations": true, "registration_count": true,
	}
	var walk func(v any)
	walk = func(v any) {
		switch node := v.(type) {
		case map[string]any:
			for k, child := range node {
				if forbidden[strings.ToLower(k)] {
					t.Fatalf("forbidden headcount key %q found in HTTP JSON response", k)
				}
				walk(child)
			}
		case []any:
			for _, child := range node {
				walk(child)
			}
		}
	}
	walk(decoded)
}

func TestInsightsRoutesCORSHeadOptionsGzipETagAndErrors(t *testing.T) {
	_, _, snap := seedInsightsFixture(t, 0)
	src := &staticInsightsSource{} // 初始为空：模拟首份快照未就绪

	pubOpts := httpserver.DefaultPublicReadOptions()
	pubOpts.SourceRequestsPerMinute = 100
	publicRead, err := httpserver.NewPublicRead(pubOpts)
	if err != nil {
		t.Fatal(err)
	}
	router := httpserver.NewRouterWithReadiness(quietLogger(), func(context.Context) bool { return true })
	if err := httpserver.MountInsights(router, src, publicRead); err != nil {
		t.Fatal(err)
	}

	// 1. 首份快照就绪前，三个接口均返回 503 insights_unavailable，带 CORS 头且不写 ETag。
	for _, path := range []string{"/v1/insights/overview", "/v1/insights/models", "/v1/insights/models/model-alpha"} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.RemoteAddr = "198.51.100.10:1234"
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("GET %s before ready: status=%d, want 503", path, rec.Code)
		}
		assertPublicReadCORSHeaders(t, rec.Header())
		if rec.Header().Get("ETag") != "" {
			t.Fatalf("503 response must not set ETag: %q", rec.Header().Get("ETag"))
		}
		var errBody struct {
			Error struct {
				Code string `json:"code"`
			} `json:"error"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &errBody); err != nil || errBody.Error.Code != "insights_unavailable" {
			t.Fatalf("GET %s before ready body=%q", path, rec.Body.String())
		}
	}

	// 发布快照。
	src.set(snap, nil)

	// 2. OPTIONS 预检返回 204 + CORS；非只读方法返回 405；尾随斜杠返回 404。
	for _, path := range []string{"/v1/insights/overview", "/v1/insights/models", "/v1/insights/models/model-alpha"} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodOptions, path, nil)
		req.RemoteAddr = "198.51.100.10:1234"
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusNoContent {
			t.Fatalf("OPTIONS %s: status=%d, want 204", path, rec.Code)
		}
		assertPublicReadCORSHeaders(t, rec.Header())

		recPost := httptest.NewRecorder()
		reqPost := httptest.NewRequest(http.MethodPost, path, nil)
		reqPost.RemoteAddr = "198.51.100.10:1234"
		router.ServeHTTP(recPost, reqPost)
		if recPost.Code != http.StatusMethodNotAllowed {
			t.Fatalf("POST %s: status=%d, want 405", path, recPost.Code)
		}
	}
	recSlash := httptest.NewRecorder()
	reqSlash := httptest.NewRequest(http.MethodGet, "/v1/insights/models/", nil)
	reqSlash.RemoteAddr = "198.51.100.10:1234"
	router.ServeHTTP(recSlash, reqSlash)
	if recSlash.Code != http.StatusNotFound {
		t.Fatalf("GET /v1/insights/models/ status=%d, want 404", recSlash.Code)
	}

	// 3. 校验三个接口的 200 JSON、弱 ETag、Cache-Control、HEAD、304、gzip 与无人数字段。
	for _, path := range []string{
		"/v1/insights/overview",
		"/v1/insights/models?granularity=day&top=10&rank_by=tokens",
		"/v1/insights/models/Model-Alpha-Alias?granularity=day",
	} {
		// 普通未压缩 GET。
		recPlain := httptest.NewRecorder()
		reqPlain := httptest.NewRequest(http.MethodGet, path, nil)
		reqPlain.RemoteAddr = "198.51.100.10:1234"
		router.ServeHTTP(recPlain, reqPlain)
		if recPlain.Code != http.StatusOK {
			t.Fatalf("GET %s status=%d body=%q", path, recPlain.Code, recPlain.Body.String())
		}
		assertPublicReadCORSHeaders(t, recPlain.Header())
		if recPlain.Header().Get("Cache-Control") != "no-cache" {
			t.Fatalf("GET %s Cache-Control=%q, want no-cache", path, recPlain.Header().Get("Cache-Control"))
		}
		if recPlain.Header().Get("Content-Encoding") != "" {
			t.Fatalf("plain GET %s unexpectedly compressed: %q", path, recPlain.Header().Get("Content-Encoding"))
		}
		if !strings.Contains(recPlain.Header().Get("Vary"), "Accept-Encoding") {
			t.Fatalf("GET %s missing Vary: Accept-Encoding: %+v", path, recPlain.Header())
		}
		etag := recPlain.Header().Get("ETag")
		if !strings.HasPrefix(etag, `W/"`) || !strings.HasSuffix(etag, `"`) {
			t.Fatalf("GET %s ETag=%q, want weak ETag W/\"...\"", path, etag)
		}
		assertNoInsightsHeadcountKeys(t, recPlain.Body.Bytes())

		// 带 Accept-Encoding: gzip 的 GET：响应体 >= 1 KiB 时必须压缩且解压后与明文逐字节一致。
		recGzip := httptest.NewRecorder()
		reqGzip := httptest.NewRequest(http.MethodGet, path, nil)
		reqGzip.RemoteAddr = "198.51.100.10:1234"
		reqGzip.Header.Set("Accept-Encoding", "gzip")
		router.ServeHTTP(recGzip, reqGzip)
		if recGzip.Code != http.StatusOK {
			t.Fatalf("gzip GET %s status=%d", path, recGzip.Code)
		}
		if len(recPlain.Body.Bytes()) >= 1024 {
			if recGzip.Header().Get("Content-Encoding") != "gzip" {
				t.Fatalf("gzip GET %s expected Content-Encoding: gzip (plain=%d bytes)", path, len(recPlain.Body.Bytes()))
			}
			gr, err := gzip.NewReader(bytes.NewReader(recGzip.Body.Bytes()))
			if err != nil {
				t.Fatalf("gzip reader %s: %v", path, err)
			}
			decoded, err := io.ReadAll(gr)
			_ = gr.Close()
			if err != nil {
				t.Fatalf("gzip decompress %s: %v", path, err)
			}
			if !bytes.Equal(decoded, recPlain.Body.Bytes()) {
				t.Fatalf("gzip GET %s decompressed body differs from plain GET", path)
			}
		}

		// HEAD 返回 200、ETag、Cache-Control、Content-Type 且无响应体。
		recHead := httptest.NewRecorder()
		reqHead := httptest.NewRequest(http.MethodHead, path, nil)
		reqHead.RemoteAddr = "198.51.100.10:1234"
		router.ServeHTTP(recHead, reqHead)
		if recHead.Code != http.StatusOK || recHead.Body.Len() != 0 {
			t.Fatalf("HEAD %s status=%d bodyLen=%d", path, recHead.Code, recHead.Body.Len())
		}
		if recHead.Header().Get("ETag") != etag || recHead.Header().Get("Cache-Control") != "no-cache" {
			t.Fatalf("HEAD %s headers mismatch: etag=%q cc=%q", path, recHead.Header().Get("ETag"), recHead.Header().Get("Cache-Control"))
		}

		// If-None-Match 命中弱 ETag（包括列表形式与去掉 W/ 的弱比较形式）返回 304 且无正文。
		for _, inm := range []string{etag, `"stale-1", ` + etag, strings.TrimPrefix(etag, "W/")} {
			rec304 := httptest.NewRecorder()
			req304 := httptest.NewRequest(http.MethodGet, path, nil)
			req304.RemoteAddr = "198.51.100.10:1234"
			req304.Header.Set("If-None-Match", inm)
			req304.Header.Set("Accept-Encoding", "gzip")
			router.ServeHTTP(rec304, req304)
			if rec304.Code != http.StatusNotModified || rec304.Body.Len() != 0 {
				t.Fatalf("GET %s If-None-Match=%q: status=%d bodyLen=%d", path, inm, rec304.Code, rec304.Body.Len())
			}
			if rec304.Header().Get("ETag") != etag || rec304.Header().Get("Cache-Control") != "no-cache" {
				t.Fatalf("304 %s headers mismatch: etag=%q cc=%q", path, rec304.Header().Get("ETag"), rec304.Header().Get("Cache-Control"))
			}
			if rec304.Header().Get("Content-Encoding") != "" {
				t.Fatalf("304 %s must not set Content-Encoding: %q", path, rec304.Header().Get("Content-Encoding"))
			}
			assertPublicReadCORSHeaders(t, rec304.Header())
		}
	}

	// 4. 默认参数、显式默认值与忽略的 range 参数产生同一 ETag；别名与规范名产生同一 ETag；不同 granularity 产生不同 ETag。
	getETag := func(path string) string {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodHead, path, nil)
		req.RemoteAddr = "198.51.100.10:1234"
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("HEAD %s status=%d", path, rec.Code)
		}
		return rec.Header().Get("ETag")
	}
	if a, b := getETag("/v1/insights/models"), getETag("/v1/insights/models?granularity=day&top=10&rank_by=tokens"); a != b {
		t.Fatalf("default vs explicit models ETag mismatch: %q vs %q", a, b)
	}
	if a, b := getETag("/v1/insights/models"), getETag("/v1/insights/models?range=30d"); a != b {
		t.Fatalf("default vs ignored range=30d models ETag mismatch: %q vs %q", a, b)
	}
	if a, b := getETag("/v1/insights/models?granularity=day"), getETag("/v1/insights/models?granularity=week"); a == b {
		t.Fatalf("day vs week models ETag must differ: %q", a)
	}
	if a, b := getETag("/v1/insights/models/model-alpha"), getETag("/v1/insights/models/Model-Alpha-Alias"); a != b {
		t.Fatalf("canonical vs alias model detail ETag mismatch: %q vs %q", a, b)
	}
	if a, b := getETag("/v1/insights/models/model-alpha"), getETag("/v1/insights/models/model-alpha?range=30d"); a != b {
		t.Fatalf("default vs ignored range=30d model detail ETag mismatch: %q vs %q", a, b)
	}

	// 校验响应字段：回显 granularity（及 models 的 top/rank_by），不包含 range；day 返回 31 桶，week 返回 53 个周一桶。
	{
		recDay := httptest.NewRecorder()
		reqDay := httptest.NewRequest(http.MethodGet, "/v1/insights/models?range=30d", nil)
		reqDay.RemoteAddr = "198.51.100.10:1234"
		router.ServeHTTP(recDay, reqDay)
		if recDay.Code != http.StatusOK {
			t.Fatalf("GET /v1/insights/models?range=30d status=%d", recDay.Code)
		}
		var rawDay map[string]any
		if err := json.Unmarshal(recDay.Body.Bytes(), &rawDay); err != nil {
			t.Fatal(err)
		}
		if _, hasRange := rawDay["range"]; hasRange {
			t.Fatalf("models response must omit range field: %v", rawDay["range"])
		}
		if rawDay["granularity"] != "day" || rawDay["top"] != "10" || rawDay["rank_by"] != "tokens" {
			t.Fatalf("models day echo mismatch: gran=%v top=%v rank_by=%v", rawDay["granularity"], rawDay["top"], rawDay["rank_by"])
		}
		if starts, ok := rawDay["starts"].([]any); !ok || len(starts) != 31 {
			t.Fatalf("models day starts len = %d, want 31", len(starts))
		}

		recWeek := httptest.NewRecorder()
		reqWeek := httptest.NewRequest(http.MethodGet, "/v1/insights/models/model-alpha?granularity=week", nil)
		reqWeek.RemoteAddr = "198.51.100.10:1234"
		router.ServeHTTP(recWeek, reqWeek)
		if recWeek.Code != http.StatusOK {
			t.Fatalf("GET model detail week status=%d", recWeek.Code)
		}
		var rawDetail map[string]any
		if err := json.Unmarshal(recWeek.Body.Bytes(), &rawDetail); err != nil {
			t.Fatal(err)
		}
		if _, hasRange := rawDetail["range"]; hasRange {
			t.Fatalf("model detail response must omit range field: %v", rawDetail["range"])
		}
		if complete, ok := rawDetail["current_complete"]; !ok || complete != nil || rawDetail["granularity"] != "week" || rawDetail["previous"] != nil {
			t.Fatalf("model detail week mismatch: gran=%v current_complete=%v prev=%v", rawDetail["granularity"], complete, rawDetail["previous"])
		}
		starts, ok := rawDetail["starts"].([]any)
		if !ok || len(starts) != 53 {
			t.Fatalf("model detail week starts len = %d, want 53", len(starts))
		}
		for i, item := range starts {
			d, err := time.Parse("2006-01-02", item.(string))
			if err != nil || d.Weekday() != time.Monday {
				t.Fatalf("model detail week bucket %d start %v is not Monday", i, item)
			}
		}
	}

	// 5. 400 invalid_parameter（含坏查询串、重复参数、已移除的 month 粒度）与 404 model_not_found 错误信封（带 CORS，不写 ETag）。
	for _, tc := range []struct {
		path   string
		status int
		code   string
	}{
		{"/v1/insights/models?granularity=month", http.StatusBadRequest, "invalid_parameter"},
		{"/v1/insights/models?top=51", http.StatusBadRequest, "invalid_parameter"},
		{"/v1/insights/models?rank_by=ttft", http.StatusBadRequest, "invalid_parameter"},
		{"/v1/insights/models?top=all;x=1", http.StatusBadRequest, "invalid_parameter"},
		{"/v1/insights/models?granularity=%ZZ", http.StatusBadRequest, "invalid_parameter"},
		{"/v1/insights/models?top=10&top=10", http.StatusBadRequest, "invalid_parameter"},
		{"/v1/insights/models/model-alpha?granularity=month", http.StatusBadRequest, "invalid_parameter"},
		{"/v1/insights/models/model-alpha?granularity=hour", http.StatusBadRequest, "invalid_parameter"},
		{"/v1/insights/models/model-alpha?granularity=day;x=1", http.StatusBadRequest, "invalid_parameter"},
		{"/v1/insights/models/model-alpha?granularity=%ZZ", http.StatusBadRequest, "invalid_parameter"},
		{"/v1/insights/models/model-alpha?granularity=day&granularity=day", http.StatusBadRequest, "invalid_parameter"},
		{"/v1/insights/models/does-not-exist", http.StatusNotFound, "model_not_found"},
	} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, tc.path, nil)
		req.RemoteAddr = "198.51.100.10:1234"
		router.ServeHTTP(rec, req)
		if rec.Code != tc.status {
			t.Fatalf("GET %s status=%d, want %d; body=%q", tc.path, rec.Code, tc.status, rec.Body.String())
		}
		assertPublicReadCORSHeaders(t, rec.Header())
		if rec.Header().Get("ETag") != "" {
			t.Fatalf("error %s must not set ETag: %q", tc.path, rec.Header().Get("ETag"))
		}
		var errBody struct {
			Error struct {
				Code string `json:"code"`
			} `json:"error"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &errBody); err != nil || errBody.Error.Code != tc.code {
			t.Fatalf("GET %s error code=%q, want %q", tc.path, errBody.Error.Code, tc.code)
		}
	}

	// 不认识的参数在查询串格式合法时应忽略（两个模型接口）。
	for _, path := range []string{
		"/v1/insights/models?unknown_param=123",
		"/v1/insights/models/model-alpha?unknown_param=123",
	} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.RemoteAddr = "198.51.100.10:1234"
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s with unknown param: status=%d, want 200; body=%q", path, rec.Code, rec.Body.String())
		}
	}
}

func TestInsightsWeekTopAllManyModelsAndWildcardIfNoneMatch(t *testing.T) {
	// 2 个基础模型 + 148 个额外模型 = 150 个活跃模型；不再设单次格数上限，week + top=all 返回 200，If-None-Match: * 直接返回 304。
	_, _, snap := seedInsightsFixture(t, 148)
	src := &staticInsightsSource{snap: snap}

	publicRead, err := httpserver.NewPublicRead(httpserver.DefaultPublicReadOptions())
	if err != nil {
		t.Fatal(err)
	}
	router := httpserver.NewRouterWithReadiness(quietLogger(), func(context.Context) bool { return true })
	if err := httpserver.MountInsights(router, src, publicRead); err != nil {
		t.Fatal(err)
	}

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/v1/insights/models?granularity=week&top=all", nil)
	req.RemoteAddr = "198.51.100.11:1234"
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("week+top=all with 150 models: status=%d, want 200; body=%q", rec.Code, rec.Body.String())
	}
	var decoded insights.ModelsResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &decoded); err != nil {
		t.Fatal(err)
	}
	if len(decoded.Starts) != 53 || len(decoded.Series) != 150 || decoded.Other != nil {
		t.Fatalf("unexpected week+top=all payload: starts=%d series=%d other=%v", len(decoded.Starts), len(decoded.Series), decoded.Other)
	}

	for _, path := range []string{
		"/v1/insights/overview",
		"/v1/insights/models?granularity=week&top=all",
		"/v1/insights/models/model-alpha?granularity=week",
	} {
		recStar := httptest.NewRecorder()
		reqStar := httptest.NewRequest(http.MethodGet, path, nil)
		reqStar.RemoteAddr = "198.51.100.11:1234"
		reqStar.Header.Set("If-None-Match", "*")
		router.ServeHTTP(recStar, reqStar)
		if recStar.Code != http.StatusNotModified {
			t.Fatalf("If-None-Match: * on %s status=%d, want 304", path, recStar.Code)
		}
	}
}

type blockingResponseWriter struct {
	*httptest.ResponseRecorder
	started chan struct{}
	release <-chan struct{}
	once    sync.Once
}

func (w *blockingResponseWriter) Write(p []byte) (int, error) {
	w.once.Do(func() {
		close(w.started)
		<-w.release
	})
	return w.ResponseRecorder.Write(p)
}

func TestInsightsConcurrencyLimitBusyAnd304Bypass(t *testing.T) {
	_, _, snap := seedInsightsFixture(t, 0)
	src := &staticInsightsSource{snap: snap}

	publicRead, err := httpserver.NewPublicRead(httpserver.DefaultPublicReadOptions())
	if err != nil {
		t.Fatal(err)
	}
	router := httpserver.NewRouterWithReadiness(quietLogger(), func(context.Context) bool { return true })

	// 用 OnCompute 精确控制前两次计算停留在计算名额内，验证排队超时与释放恢复。
	var computeCalls atomic.Int32
	started1 := make(chan struct{})
	started2 := make(chan struct{})
	release1 := make(chan struct{})
	release2 := make(chan struct{})
	var blockActive atomic.Bool

	opts := httpserver.DefaultInsightsHTTPOptions()
	opts.MaxConcurrentComputes = 2
	opts.QueueTimeout = 60 * time.Millisecond
	opts.RetryAfterSeconds = 5
	opts.OnCompute = func(ctx context.Context) {
		if !blockActive.Load() {
			return
		}
		switch computeCalls.Add(1) {
		case 1:
			close(started1)
			select {
			case <-release1:
			case <-ctx.Done():
			}
		case 2:
			close(started2)
			select {
			case <-release2:
			case <-ctx.Done():
			}
		}
	}
	if err := httpserver.MountInsightsWithOptions(router, src, publicRead, opts); err != nil {
		t.Fatal(err)
	}

	// 先拿一份有效弱 ETag。
	recInit := httptest.NewRecorder()
	reqInit := httptest.NewRequest(http.MethodGet, "/v1/insights/overview", nil)
	reqInit.RemoteAddr = "198.51.100.12:1234"
	router.ServeHTTP(recInit, reqInit)
	if recInit.Code != http.StatusOK {
		t.Fatalf("initial overview status=%d", recInit.Code)
	}
	etag := recInit.Header().Get("ETag")

	blockActive.Store(true)
	var doneWG sync.WaitGroup
	var blockedDone atomic.Int32
	launchBlocked := func() {
		doneWG.Add(1)
		go func() {
			defer doneWG.Done()
			rec := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodGet, "/v1/insights/models?granularity=day", nil)
			req.RemoteAddr = "198.51.100.12:1234"
			router.ServeHTTP(rec, req)
			if rec.Code == http.StatusOK {
				blockedDone.Add(1)
			}
		}()
	}
	launchBlocked()
	launchBlocked()
	defer func() {
		select {
		case <-release1:
		default:
			close(release1)
		}
		select {
		case <-release2:
		default:
			close(release2)
		}
		doneWG.Wait()
	}()

	<-started1
	<-started2

	// 当 2 个计算名额全被占满时：
	// (a) 命中 ETag 的 304 请求不占计算名额，必须立即返回 304。
	rec304 := httptest.NewRecorder()
	req304 := httptest.NewRequest(http.MethodGet, "/v1/insights/overview", nil)
	req304.RemoteAddr = "198.51.100.12:1234"
	req304.Header.Set("If-None-Match", etag)
	router.ServeHTTP(rec304, req304)
	if rec304.Code != http.StatusNotModified {
		t.Fatalf("304 while compute slots full: status=%d, want 304", rec304.Code)
	}

	// (b) 第 3 个需要计算的请求排队超时后必须返回 503 insights_busy + Retry-After + CORS。
	recBusy := httptest.NewRecorder()
	reqBusy := httptest.NewRequest(http.MethodGet, "/v1/insights/overview", nil)
	reqBusy.RemoteAddr = "198.51.100.12:1234"
	router.ServeHTTP(recBusy, reqBusy)
	if recBusy.Code != http.StatusServiceUnavailable {
		t.Fatalf("busy request status=%d, want 503; body=%q", recBusy.Code, recBusy.Body.String())
	}
	assertPublicReadCORSHeaders(t, recBusy.Header())
	if recBusy.Header().Get("ETag") != "" {
		t.Fatalf("503 insights_busy must not set ETag")
	}
	if ra, err := strconv.Atoi(recBusy.Header().Get("Retry-After")); err != nil || ra < 1 {
		t.Fatalf("503 insights_busy Retry-After=%q, want positive int", recBusy.Header().Get("Retry-After"))
	}
	var errBody struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if err := json.Unmarshal(recBusy.Body.Bytes(), &errBody); err != nil || errBody.Error.Code != "insights_busy" {
		t.Fatalf("busy body=%q, want insights_busy", recBusy.Body.String())
	}

	// (c) 释放一个计算名额后，正在排队的新请求应立刻获得名额并返回 200。
	queuedDone := make(chan int, 1)
	go func() {
		recQueued := httptest.NewRecorder()
		reqQueued := httptest.NewRequest(http.MethodGet, "/v1/insights/overview", nil)
		reqQueued.RemoteAddr = "198.51.100.12:1234"
		router.ServeHTTP(recQueued, reqQueued)
		queuedDone <- recQueued.Code
	}()
	time.Sleep(15 * time.Millisecond)
	close(release1)
	if code := <-queuedDone; code != http.StatusOK {
		t.Fatalf("queued request after slot release: status=%d, want 200", code)
	}
	close(release2)
	doneWG.Wait()
	if blockedDone.Load() != 2 {
		t.Fatalf("blocked requests completed=%d, want 2", blockedDone.Load())
	}
}

func TestInsightsComputeSlotReleasedBeforeResponseWrite(t *testing.T) {
	_, _, snap := seedInsightsFixture(t, 0)
	src := &staticInsightsSource{snap: snap}

	publicRead, err := httpserver.NewPublicRead(httpserver.DefaultPublicReadOptions())
	if err != nil {
		t.Fatal(err)
	}
	router := httpserver.NewRouterWithReadiness(quietLogger(), func(context.Context) bool { return true })
	opts := httpserver.DefaultInsightsHTTPOptions()
	opts.MaxConcurrentComputes = 1
	opts.QueueTimeout = 60 * time.Millisecond
	opts.RetryAfterSeconds = 5
	if err := httpserver.MountInsightsWithOptions(router, src, publicRead, opts); err != nil {
		t.Fatal(err)
	}

	// 即便最大并发计算名额为 1，两个在写出响应体时阻塞的慢客户端也不能占着名额：
	// 两者都应顺利进入 Write，且期间后续计算请求仍可立刻返回 200。
	started1 := make(chan struct{})
	started2 := make(chan struct{})
	release1 := make(chan struct{})
	release2 := make(chan struct{})
	var doneWG sync.WaitGroup
	var writeDone atomic.Int32
	launchSlowWriter := func(path string, started chan struct{}, release <-chan struct{}) {
		doneWG.Add(1)
		go func() {
			defer doneWG.Done()
			bw := &blockingResponseWriter{
				ResponseRecorder: httptest.NewRecorder(),
				started:          started,
				release:          release,
			}
			req := httptest.NewRequest(http.MethodGet, path, nil)
			req.RemoteAddr = "198.51.100.13:1234"
			router.ServeHTTP(bw, req)
			if bw.Code == http.StatusOK && json.Valid(bw.Body.Bytes()) {
				writeDone.Add(1)
			}
		}()
	}
	launchSlowWriter("/v1/insights/overview", started1, release1)
	launchSlowWriter("/v1/insights/models?granularity=day", started2, release2)
	defer func() {
		select {
		case <-release1:
		default:
			close(release1)
		}
		select {
		case <-release2:
		default:
			close(release2)
		}
		doneWG.Wait()
	}()

	select {
	case <-started1:
	case <-time.After(time.Second):
		t.Fatal("slow writer 1 did not reach Write")
	}
	select {
	case <-started2:
	case <-time.After(time.Second):
		t.Fatal("slow writer 2 did not reach Write while writer 1 was blocked")
	}

	for _, path := range []string{
		"/v1/insights/overview",
		"/v1/insights/models?granularity=day",
		"/v1/insights/models/model-alpha?granularity=day",
	} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.RemoteAddr = "198.51.100.13:1234"
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s while slow writers blocked in Write: status=%d, want 200; body=%q", path, rec.Code, rec.Body.String())
		}
	}

	close(release1)
	close(release2)
	doneWG.Wait()
	if writeDone.Load() != 2 {
		t.Fatalf("slow writer completions = %d, want 2", writeDone.Load())
	}
}

func TestInsightsSharesPublicReadRateLimit(t *testing.T) {
	_, _, snap := seedInsightsFixture(t, 0)
	src := &staticInsightsSource{snap: snap}

	now := time.Date(2026, 12, 2, 12, 0, 0, 0, time.UTC)
	pubOpts := httpserver.DefaultPublicReadOptions()
	pubOpts.SourceRequestsPerMinute = 3
	pubOpts.GlobalRequestsPerMinute = 100
	pubOpts.Now = func() time.Time { return now }
	publicRead, err := httpserver.NewPublicRead(pubOpts)
	if err != nil {
		t.Fatal(err)
	}
	router := httpserver.NewRouterWithReadiness(quietLogger(), func(context.Context) bool { return true })
	if err := httpserver.MountModels(router, newStaticModelCatalog(`{"models":[]}`), publicRead); err != nil {
		t.Fatal(err)
	}
	if err := httpserver.MountInsights(router, src, publicRead); err != nil {
		t.Fatal(err)
	}

	send := func(method, path string, headers map[string]string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(method, path, nil)
		req.RemoteAddr = "198.51.100.77:5555"
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		router.ServeHTTP(rec, req)
		return rec
	}

	// OPTIONS 不扣额度。
	if rec := send(http.MethodOptions, "/v1/insights/overview", nil); rec.Code != http.StatusNoContent {
		t.Fatalf("OPTIONS status=%d, want 204", rec.Code)
	}
	// 1) /v1/models 占 1 次；2) /v1/insights/overview GET 占 1 次；3) 304 占 1 次 -> 共 3 次达限。
	if rec := send(http.MethodGet, "/v1/models", nil); rec.Code != http.StatusOK {
		t.Fatalf("GET /v1/models status=%d", rec.Code)
	}
	ov := send(http.MethodGet, "/v1/insights/overview", nil)
	if ov.Code != http.StatusOK {
		t.Fatalf("GET /v1/insights/overview status=%d", ov.Code)
	}
	if rec := send(http.MethodGet, "/v1/insights/overview", map[string]string{"If-None-Match": ov.Header().Get("ETag")}); rec.Code != http.StatusNotModified {
		t.Fatalf("304 /v1/insights/overview status=%d", rec.Code)
	}
	// 第 4 次跨端点触发共享 429 public_read_rate_limited（含 Retry-After 与 CORS）。
	assertPublicReadRateLimited(t, send(http.MethodGet, "/v1/insights/models", nil), false)
	assertPublicReadRateLimited(t, send(http.MethodHead, "/v1/insights/models/model-alpha", nil), true)
}

func TestInsightsModelsOnlyCurrentPeriodAndDetailPrevious(t *testing.T) {
	ctx := context.Background()
	db, err := storage.Open(ctx, filepath.Join(t.TempDir(), "http-insights-current-only.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	if err := storage.InitSchema(ctx, db.Writer); err != nil {
		t.Fatal(err)
	}
	// today = 2026-12-02, current = [2026-11-02..2026-12-02], previous = [2026-10-03..2026-11-01]。
	if _, err := db.Writer.Exec(`UPDATE insights_state SET since_day = '2026-10-03' WHERE id = 1`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer.Exec(`INSERT OR REPLACE INTO report_window(id, closed_before_day) VALUES(1, '2026-12-01')`); err != nil {
		t.Fatal(err)
	}

	cat, err := models.LoadBytes([]byte(`{"currency":"USD","price_unit":"per_million_tokens","models":[
		{"model_name":"model-alpha","alias":[],"prices":{"default":{"input":"5","output":"25","cache_read":"0.5","cache_write":"6.25"}}},
		{"model_name":"model-beta","alias":[],"prices":{"default":{"input":"2","output":"10","cache_read":"0.2","cache_write":null}}},
		{"model_name":"model-nocache","alias":[],"prices":{"default":{"input":"30","output":"180","cache_read":null,"cache_write":null}}}
	]}`))
	if err != nil {
		t.Fatal(err)
	}
	reg, err := models.Register(ctx, db.Writer, cat)
	if err != nil {
		t.Fatal(err)
	}
	alphaID, _ := reg.CanonicalID("model-alpha")
	betaID, _ := reg.CanonicalID("model-beta")
	nocacheID, _ := reg.CanonicalID("model-nocache")

	insertModelDaily := func(day string, modelID, total, inp, out, req, suc int64) {
		if _, err := db.Writer.Exec(`INSERT INTO model_daily_stats(
			day,model_id,seat_count,user_count,
			total_tokens,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,reasoning_tokens,
			request_count,success_count,ttft_sum_ms,ttft_samples,latency_sum_ms,latency_samples
		) VALUES(?,?,2,2,?,?,?,0,0,0,?,?,100.0,?,400.0,?)`,
			day, modelID, total, inp, out, req, suc, suc, suc,
		); err != nil {
			t.Fatal(err)
		}
	}

	// 上期 2026-10-10：model-alpha 与 model-nocache 活跃。
	insertModelDaily("2026-10-10", alphaID, 200, 120, 80, 1, 1)
	insertModelDaily("2026-10-10", nocacheID, 500, 300, 200, 1, 1)
	insertModelDaily("2026-10-10", 0, 700, 420, 280, 2, 2)

	// 本期完整日 2026-11-30：model-alpha 与 model-beta 活跃；model-nocache 无用量。
	insertModelDaily("2026-11-30", alphaID, 1000, 600, 400, 3, 3)
	insertModelDaily("2026-11-30", betaID, 600, 360, 240, 2, 2)
	insertModelDaily("2026-11-30", 0, 1600, 960, 640, 5, 5)

	today := time.Date(2026, 12, 2, 12, 0, 0, 0, time.UTC)
	snapFull, err := insights.ReadSnapshot(ctx, db.Reader, reg, today)
	if err != nil {
		t.Fatal(err)
	}
	src := &staticInsightsSource{snap: snapFull}

	publicRead, err := httpserver.NewPublicRead(httpserver.DefaultPublicReadOptions())
	if err != nil {
		t.Fatal(err)
	}
	router := httpserver.NewRouterWithReadiness(quietLogger(), func(context.Context) bool { return true })
	if err := httpserver.MountInsights(router, src, publicRead); err != nil {
		t.Fatal(err)
	}

	getJSON := func(path string, dst any) {
		t.Helper()
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.RemoteAddr = "198.51.100.88:4444"
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s status=%d, want 200; body=%q", path, rec.Code, rec.Body.String())
		}
		if err := json.Unmarshal(rec.Body.Bytes(), dst); err != nil {
			t.Fatalf("GET %s invalid JSON: %v", path, err)
		}
	}

	assertCurrentUsage := func(items []insights.ModelSummary) {
		t.Helper()
		for _, item := range items {
			tokens, err := strconv.ParseInt(item.Current.TotalTokens, 10, 64)
			if err != nil {
				t.Fatalf("model %s invalid current.total_tokens %q: %v", item.Model, item.Current.TotalTokens, err)
			}
			if tokens <= 0 {
				t.Fatalf("model %s in models[] must have positive current total_tokens: %+v", item.Model, item.Current)
			}
		}
	}

	// 1. 上期完整覆盖：models[] 仅含本期模型（model-alpha、model-beta），不含仅上期活跃的 model-nocache。
	var listFull insights.ModelsResponse
	getJSON("/v1/insights/models?granularity=day", &listFull)
	if len(listFull.Models) != 2 {
		t.Fatalf("models[] len = %d, want 2: %+v", len(listFull.Models), listFull.Models)
	}
	if listFull.Models[0].Model != "model-alpha" || listFull.Models[0].Current.TotalTokens != "1000" ||
		listFull.Models[0].CurrentComplete == nil || listFull.Models[0].CurrentComplete.TotalTokens != "1000" ||
		listFull.Models[0].Previous == nil || listFull.Models[0].Previous.TotalTokens != "200" {
		t.Fatalf("model-alpha summary = %+v", listFull.Models[0])
	}
	if listFull.Models[1].Model != "model-beta" || listFull.Models[1].Current.TotalTokens != "600" ||
		listFull.Models[1].Previous == nil || listFull.Models[1].Previous.TotalTokens != "0" {
		t.Fatalf("model-beta summary = %+v", listFull.Models[1])
	}
	assertCurrentUsage(listFull.Models)

	// 2. 单模型详情仍返回仅在上期活跃的 model-nocache（current=0, previous=500）。
	var detail insights.ModelDetailResponse
	getJSON("/v1/insights/models/model-nocache?granularity=day", &detail)
	if detail.Current.TotalTokens != "0" || detail.CurrentComplete == nil || detail.CurrentComplete.TotalTokens != "0" || detail.Previous == nil || detail.Previous.TotalTokens != "500" {
		t.Fatalf("model-nocache detail = current:%+v current_complete:%+v previous:%+v", detail.Current, detail.CurrentComplete, detail.Previous)
	}

	// 3. 上期覆盖不全（since_day = 2026-10-04）：models[] 仍仅含本期模型且 previous 均为 null。
	if _, err := db.Writer.Exec(`UPDATE insights_state SET since_day = '2026-10-04' WHERE id = 1`); err != nil {
		t.Fatal(err)
	}
	snapPartial, err := insights.ReadSnapshot(ctx, db.Reader, reg, today)
	if err != nil {
		t.Fatal(err)
	}
	src.set(snapPartial, nil)

	var listPartial insights.ModelsResponse
	getJSON("/v1/insights/models?granularity=day", &listPartial)
	if len(listPartial.Models) != 2 ||
		listPartial.Models[0].Model != "model-alpha" || listPartial.Models[0].CurrentComplete != nil || listPartial.Models[0].Previous != nil ||
		listPartial.Models[1].Model != "model-beta" || listPartial.Models[1].CurrentComplete != nil || listPartial.Models[1].Previous != nil {
		t.Fatalf("partial coverage models[] = %+v", listPartial.Models)
	}
	assertCurrentUsage(listPartial.Models)
}

func TestInsightsHTTPZeroTokenFilteringConservationAndETag(t *testing.T) {
	ctx := context.Background()
	db, err := storage.Open(ctx, filepath.Join(t.TempDir(), "http-insights-zero-tokens.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	if err := storage.InitSchema(ctx, db.Writer); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer.Exec(`UPDATE insights_state SET since_day = '2026-10-03' WHERE id = 1`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer.Exec(`INSERT OR REPLACE INTO report_window(id, closed_before_day) VALUES(1, '2026-12-01')`); err != nil {
		t.Fatal(err)
	}

	cat, err := models.LoadBytes([]byte(`{"currency":"USD","price_unit":"per_million_tokens","models":[
		{"model_name":"model-alpha","alias":[],"prices":{"default":{"input":"5","output":"25","cache_read":"0.5","cache_write":"6.25"}}},
		{"model_name":"model-failed-only","alias":[],"prices":{"default":{"input":"1","output":"2","cache_read":"0.1","cache_write":null}}},
		{"model_name":"model-zero-success","alias":[],"prices":{"default":{"input":"2","output":"4","cache_read":"0.2","cache_write":null}}}
	]}`))
	if err != nil {
		t.Fatal(err)
	}
	reg, err := models.Register(ctx, db.Writer, cat)
	if err != nil {
		t.Fatal(err)
	}
	alphaID, _ := reg.CanonicalID("model-alpha")
	failedID, _ := reg.CanonicalID("model-failed-only")
	zeroSuccessID, _ := reg.CanonicalID("model-zero-success")

	insertModelDaily := func(day string, modelID, total, inp, out, req, suc int64, ttft, lat float64) {
		if _, err := db.Writer.Exec(`INSERT INTO model_daily_stats(
			day,model_id,seat_count,user_count,
			total_tokens,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,reasoning_tokens,
			request_count,success_count,ttft_sum_ms,ttft_samples,latency_sum_ms,latency_samples
		) VALUES(?,?,2,2,?,?,?,0,0,0,?,?,?,?,?,?)`,
			day, modelID, total, inp, out, req, suc, ttft, suc, lat, suc,
		); err != nil {
			t.Fatal(err)
		}
	}

	// 2026-11-29：仅有零 token 行的已汇总封窗日（含 (day, 0) 标记与残留 daily_stats）。
	insertModelDaily("2026-11-29", failedID, 0, 0, 0, 40, 0, 0, 0)
	insertModelDaily("2026-11-29", 0, 0, 0, 0, 40, 0, 0, 0)

	// 2026-11-30：正向模型（含部分失败请求）与两个零 token 模型混存。
	insertModelDaily("2026-11-30", alphaID, 1_000_000, 600_000, 400_000, 12, 10, 200.0, 1000.0)
	insertModelDaily("2026-11-30", failedID, 0, 0, 0, 500, 0, 0, 0)
	insertModelDaily("2026-11-30", zeroSuccessID, 0, 0, 0, 300, 300, 900.0, 3000.0)
	insertModelDaily("2026-11-30", 0, 1_000_000, 600_000, 400_000, 812, 310, 1100.0, 4000.0)

	if _, err := db.Writer.Exec(`INSERT INTO clients(id,github_id,server_id,display_name,avatar_id,created_at_ms) VALUES(1,1001,'550e8400-e29b-41d4-a716-446655440001','seat-1',1,0)`); err != nil {
		t.Fatal(err)
	}
	// 残留 daily_stats 落在已汇总的 2026-11-29，必须被跳过。
	if _, err := db.Writer.Exec(`INSERT INTO daily_reports(day,client_id,received_at_ms) VALUES('2026-11-29',1,0),('2026-12-02',1,0)`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer.Exec(`INSERT INTO daily_stats VALUES
		('2026-11-29',1,0,999999,600000,399999,0,0,0,99,99,100,99,500,99),
		('2026-11-29',1,?,999999,600000,399999,0,0,0,99,99,100,99,500,99),
		('2026-12-02',1,0,200000,120000,80000,0,0,0,25,13,50,13,200,13),
		('2026-12-02',1,?,200000,120000,80000,0,0,0,5,3,50,3,200,3),
		('2026-12-02',1,?,0,0,0,0,0,0,10,0,0,0,0,0),
		('2026-12-02',1,?,0,0,0,0,0,0,10,10,0,10,0,10)`,
		alphaID, alphaID, failedID, zeroSuccessID,
	); err != nil {
		t.Fatal(err)
	}

	now := time.Date(2026, 12, 2, 12, 0, 0, 0, time.UTC)
	snap, err := insights.ReadSnapshot(ctx, db.Reader, reg, now)
	if err != nil {
		t.Fatal(err)
	}
	src := &staticInsightsSource{snap: snap}

	publicRead, err := httpserver.NewPublicRead(httpserver.DefaultPublicReadOptions())
	if err != nil {
		t.Fatal(err)
	}
	router := httpserver.NewRouterWithReadiness(quietLogger(), func(context.Context) bool { return true })
	if err := httpserver.MountInsights(router, src, publicRead); err != nil {
		t.Fatal(err)
	}

	getResp := func(path string, inm string) *httptest.ResponseRecorder {
		t.Helper()
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.RemoteAddr = "198.51.100.89:4444"
		if inm != "" {
			req.Header.Set("If-None-Match", inm)
		}
		router.ServeHTTP(rec, req)
		return rec
	}

	// 1. /v1/insights/overview：2026-11-29 为显式 "0"/"0.00" 且 final=true；11-30 与 12-02 仅含 model-alpha。
	ovRec := getResp("/v1/insights/overview", "")
	if ovRec.Code != http.StatusOK {
		t.Fatalf("GET overview status=%d body=%q", ovRec.Code, ovRec.Body.String())
	}
	var ov insights.OverviewResponse
	if err := json.Unmarshal(ovRec.Body.Bytes(), &ov); err != nil {
		t.Fatal(err)
	}
	ovIdx := make(map[string]int, len(ov.Starts))
	for i, d := range ov.Starts {
		ovIdx[d] = i
	}
	if i := ovIdx["2026-11-29"]; !ov.Final[i] || *ov.Days.TotalTokens[i] != "0" || *ov.Days.RequestCount[i] != "0" || *ov.Days.ModelCount[i] != "0" || *ov.Days.Cost[i] != "0.00" {
		t.Fatalf("HTTP overview 2026-11-29 mismatch: final=%v tokens=%v req=%v models=%v cost=%v",
			ov.Final[i], ov.Days.TotalTokens[i], ov.Days.RequestCount[i], ov.Days.ModelCount[i], ov.Days.Cost[i])
	}
	if i := ovIdx["2026-11-30"]; *ov.Days.TotalTokens[i] != "1000000" || *ov.Days.RequestCount[i] != "12" || *ov.Days.SuccessCount[i] != "10" || *ov.Days.ModelCount[i] != "1" {
		t.Fatalf("HTTP overview 2026-11-30 leaked zero-token metrics: tokens=%s req=%s suc=%s models=%s",
			*ov.Days.TotalTokens[i], *ov.Days.RequestCount[i], *ov.Days.SuccessCount[i], *ov.Days.ModelCount[i])
	}
	if i := ovIdx["2026-12-02"]; *ov.Days.TotalTokens[i] != "200000" || *ov.Days.RequestCount[i] != "5" || *ov.Days.SuccessCount[i] != "3" || *ov.Days.ModelCount[i] != "1" {
		t.Fatalf("HTTP overview 2026-12-02 leaked zero-token metrics: tokens=%s req=%s suc=%s models=%s",
			*ov.Days.TotalTokens[i], *ov.Days.RequestCount[i], *ov.Days.SuccessCount[i], *ov.Days.ModelCount[i])
	}

	// 2. /v1/insights/models：覆盖 day/week、top=1/all、rank_by=tokens/requests/cost，仅返回 model-alpha 且与 overview 一致。
	for _, path := range []string{
		"/v1/insights/models?granularity=day&top=1&rank_by=requests",
		"/v1/insights/models?granularity=day&top=all&rank_by=cost",
		"/v1/insights/models?granularity=week&top=1&rank_by=tokens",
	} {
		rec := getResp(path, "")
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s status=%d body=%q", path, rec.Code, rec.Body.String())
		}
		var mr insights.ModelsResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &mr); err != nil {
			t.Fatal(err)
		}
		if len(mr.Models) != 1 || mr.Models[0].Model != "model-alpha" ||
			mr.Models[0].Current.TotalTokens != "1200000" || mr.Models[0].Current.RequestCount != "17" || mr.Models[0].Current.SuccessCount != "13" ||
			len(mr.Series) != 1 || mr.Series[0].Model != "model-alpha" {
			t.Fatalf("GET %s unexpected models/series: models=%+v series=%+v", path, mr.Models, mr.Series)
		}
	}

	// 3. GET /v1/insights/models/{zero-token-model} 返回 200、全零指标与 first_seen=null。
	for _, path := range []string{
		"/v1/insights/models/model-failed-only?granularity=day",
		"/v1/insights/models/model-zero-success?granularity=week",
	} {
		rec := getResp(path, "")
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s status=%d body=%q", path, rec.Code, rec.Body.String())
		}
		var dr insights.ModelDetailResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &dr); err != nil {
			t.Fatal(err)
		}
		if dr.FirstSeen != nil || dr.Current.TotalTokens != "0" || dr.Current.RequestCount != "0" || dr.Current.SuccessCount != "0" {
			t.Fatalf("GET %s expected zero metrics and first_seen=null, got %+v", path, dr)
		}
		for i, v := range dr.Buckets.TotalTokens {
			if v != nil && (*v != "0" || *dr.Buckets.RequestCount[i] != "0") {
				t.Fatalf("GET %s bucket %d non-zero: tokens=%s req=%s", path, i, *v, *dr.Buckets.RequestCount[i])
			}
		}
	}

	// 4. HTTP ETag 稳定性：向未汇总日追加零 token 记录后 304 仍命中；写入正向 token 后返回 200 与新 ETag。
	ovETag := ovRec.Header().Get("ETag")
	modelsETag := getResp("/v1/insights/models?granularity=day", "").Header().Get("ETag")
	detailETag := getResp("/v1/insights/models/model-failed-only?granularity=day", "").Header().Get("ETag")

	if _, err := db.Writer.Exec(`INSERT INTO clients(id,github_id,server_id,display_name,avatar_id,created_at_ms) VALUES(2,1002,'550e8400-e29b-41d4-a716-446655440002','seat-2',1,0)`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer.Exec(`INSERT INTO daily_reports(day,client_id,received_at_ms) VALUES('2026-12-01',2,0)`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer.Exec(`INSERT INTO daily_stats VALUES
		('2026-12-01',2,0,0,0,0,0,0,0,77,0,0,0,0,0),
		('2026-12-01',2,?,0,0,0,0,0,0,77,0,0,0,0,0)`, failedID); err != nil {
		t.Fatal(err)
	}
	snapAfterZero, err := insights.ReadSnapshot(ctx, db.Reader, reg, now)
	if err != nil {
		t.Fatal(err)
	}
	src.set(snapAfterZero, nil)

	for _, tc := range []struct {
		path string
		etag string
	}{
		{"/v1/insights/overview", ovETag},
		{"/v1/insights/models?granularity=day", modelsETag},
		{"/v1/insights/models/model-failed-only?granularity=day", detailETag},
	} {
		if rec := getResp(tc.path, tc.etag); rec.Code != http.StatusNotModified {
			t.Fatalf("after adding zero-token row, GET %s with prior ETag got %d, want 304", tc.path, rec.Code)
		}
	}

	if _, err := db.Writer.Exec(`UPDATE daily_stats SET total_tokens=100, input_tokens=60, output_tokens=40, success_count=1 WHERE day='2026-12-01' AND client_id=2`); err != nil {
		t.Fatal(err)
	}
	snapAfterPositive, err := insights.ReadSnapshot(ctx, db.Reader, reg, now)
	if err != nil {
		t.Fatal(err)
	}
	src.set(snapAfterPositive, nil)

	for _, tc := range []struct {
		path string
		etag string
	}{
		{"/v1/insights/overview", ovETag},
		{"/v1/insights/models?granularity=day", modelsETag},
		{"/v1/insights/models/model-failed-only?granularity=day", detailETag},
	} {
		rec := getResp(tc.path, tc.etag)
		if rec.Code != http.StatusOK || rec.Header().Get("ETag") == tc.etag {
			t.Fatalf("after positive-token update, GET %s status=%d etag=%q (old=%q)", tc.path, rec.Code, rec.Header().Get("ETag"), tc.etag)
		}
	}
}
