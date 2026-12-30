package test

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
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

func TestLeaderboardPaginationSearchETagAndParticipantSummary(t *testing.T) {
	ctx := context.Background()
	db, err := storage.Open(ctx, filepath.Join(t.TempDir(), "paged.db"))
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
		"models":[{"model_name":"model-paid","alias":[],"prices":{"default":{"input":"5","output":"25","cache_read":"0.5","cache_write":"6.25"}}}]
	}`))
	if err != nil {
		t.Fatal(err)
	}
	reg, err := models.Register(ctx, db.Writer, cat)
	if err != nil {
		t.Fatal(err)
	}
	paidID, _ := reg.CanonicalID("model-paid")

	// 插入 235 位活跃席位：client_id=235 用量最大(#1)，client_id=1 用量最小(#235)；
	// 其中 client_id=1 故意不报 input/cache/ttft 使其在某些榜单未上榜，用于校验跨榜汇总 null 语义。
	const totalSeats = 235
	tx, err := db.Writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	for i := 1; i <= totalSeats; i++ {
		name := fmt.Sprintf("Seat-%03d", i)
		if i == 15 {
			name = "DeepTail-Needle-Alpha"
		} else if i == 180 {
			name = "Head-Needle-Beta"
		}
		serverID := fmt.Sprintf("550e8400-e29b-41d4-a716-%012d", i)
		if _, err := tx.Exec(`INSERT INTO clients(id,github_id,server_id,display_name,avatar_id,avatar_url,created_at_ms) VALUES(?,?,?,?,1,?,0)`,
			i, i, serverID, name, fmt.Sprintf("https://avatars.githubusercontent.com/u/%d?v=4", i)); err != nil {
			t.Fatal(err)
		}
		if _, err := tx.Exec(`INSERT INTO daily_reports(day,client_id,received_at_ms) VALUES('2026-12-31',?,0)`, i); err != nil {
			t.Fatal(err)
		}
		tokens := int64(i * 100_000)
		input := int64(i * 80_000)
		output := int64(i * 20_000)
		cacheRead := int64(i * 40_000)
		ttftSamples := int64(50)
		ttftSum := float64(50 * (300 + (totalSeats - i)))
		if i == 1 {
			// Seat 1 仅有 total_tokens（input=0, output=0, ttft_samples=0）：上 usage/success/overall，但不在 cost/cache/ttft。
			input = 0
			output = 0
			cacheRead = 0
			ttftSamples = 0
			ttftSum = 0
		}
		if _, err := tx.Exec(`INSERT INTO daily_stats VALUES
			('2026-12-31',?,0,?,?,?,?,0,0,50,50,?,?,25000,50),
			('2026-12-31',?,?,?,?,?,?,0,0,50,50,?,?,25000,50)`,
			i, tokens, input, output, cacheRead, ttftSum, ttftSamples,
			i, paidID, tokens, input, output, cacheRead, ttftSum, ttftSamples); err != nil {
			t.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}

	reader, err := statistics.NewReader(db.Reader, 1000, 2*time.Second)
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

	getJSON := func(path string, headers map[string]string) (*httptest.ResponseRecorder, leaderboard.PageResponse) {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, path, nil)
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		var page leaderboard.PageResponse
		if rec.Code == http.StatusOK {
			if err := json.Unmarshal(rec.Body.Bytes(), &page); err != nil {
				t.Fatalf("unmarshal %s: %v body=%s", path, err, rec.Body.String())
			}
		}
		return rec, page
	}

	// 1. 无参默认请求返回第 1 页（100 条），附带完整 total=235 / has_more=true / top_entries / summary / ETag。
	rec1, page1 := getJSON("/v1/leaderboards/usage/today", nil)
	if rec1.Code != http.StatusOK {
		t.Fatalf("page1 status=%d body=%s", rec1.Code, rec1.Body.String())
	}
	etag1 := rec1.Header().Get("ETag")
	if etag1 == "" || rec1.Header().Get("Cache-Control") != "no-cache" {
		t.Fatalf("missing ETag or Cache-Control: etag=%q cc=%q", etag1, rec1.Header().Get("Cache-Control"))
	}
	if page1.Total != totalSeats || page1.TotalParticipants != totalSeats || page1.Offset != 0 || page1.Limit != 100 || !page1.HasMore {
		t.Fatalf("unexpected page1 metadata: total=%d tp=%d offset=%d limit=%d hasMore=%v", page1.Total, page1.TotalParticipants, page1.Offset, page1.Limit, page1.HasMore)
	}
	if len(page1.Entries) != 100 || page1.Entries[0].Rank != 1 || page1.Entries[0].ClientID != "235" || page1.Entries[99].Rank != 100 || page1.Entries[99].ClientID != "136" {
		t.Fatalf("unexpected page1 entries: len=%d first=%+v last=%+v", len(page1.Entries), page1.Entries[0], page1.Entries[len(page1.Entries)-1])
	}
	if len(page1.TopEntries) != 3 || page1.TopEntries[0].ClientID != "235" || page1.TopEntries[2].ClientID != "233" {
		t.Fatalf("unexpected top_entries: %+v", page1.TopEntries)
	}
	if page1.Summary == nil || page1.Summary.Total != totalSeats || page1.Summary.LeaderClientID != "235" || page1.Summary.MedianMetric != "11800000" {
		t.Fatalf("unexpected summary: %+v", page1.Summary)
	}

	// 2. If-None-Match 命中 304 Not Modified 且返回空正文。
	rec304, _ := getJSON("/v1/leaderboards/usage/today", map[string]string{"If-None-Match": etag1})
	if rec304.Code != http.StatusNotModified || rec304.Body.Len() != 0 || rec304.Header().Get("ETag") != etag1 {
		t.Fatalf("expected 304: status=%d len=%d etag=%q", rec304.Code, rec304.Body.Len(), rec304.Header().Get("ETag"))
	}

	// 3. 超过 100 名的分页（page=3&limit=100 与 offset=200&limit=100 均返回第 201..235 名）。
	recP3, page3 := getJSON("/v1/leaderboards/usage/today?page=3&limit=100", nil)
	if recP3.Code != http.StatusOK || page3.Offset != 200 || page3.Limit != 100 || page3.HasMore || len(page3.Entries) != 35 {
		t.Fatalf("unexpected page3: status=%d offset=%d limit=%d hasMore=%v len=%d", recP3.Code, page3.Offset, page3.Limit, page3.HasMore, len(page3.Entries))
	}
	if page3.Entries[0].Rank != 201 || page3.Entries[0].ClientID != "35" || page3.Entries[34].Rank != 235 || page3.Entries[34].ClientID != "1" {
		t.Fatalf("unexpected page3 bounds: first=%+v last=%+v", page3.Entries[0], page3.Entries[34])
	}
	if len(page3.TopEntries) != 3 || page3.TopEntries[0].ClientID != "235" {
		t.Fatalf("page3 should still carry top_entries: %+v", page3.TopEntries)
	}
	recOff, pageOff := getJSON("/v1/leaderboards/usage/today?offset=200&limit=100", nil)
	if recOff.Code != http.StatusOK || recOff.Header().Get("ETag") != recP3.Header().Get("ETag") || len(pageOff.Entries) != 35 {
		t.Fatalf("offset/page mismatch: status=%d etag1=%q etag2=%q len=%d", recOff.Code, recOff.Header().Get("ETag"), recP3.Header().Get("ETag"), len(pageOff.Entries))
	}

	// 越界 offset 返回空数组与 has_more=false。
	recBeyond, pageBeyond := getJSON("/v1/leaderboards/usage/today?offset=9999&limit=50", nil)
	if recBeyond.Code != http.StatusOK || len(pageBeyond.Entries) != 0 || pageBeyond.HasMore || pageBeyond.Total != totalSeats {
		t.Fatalf("unexpected out-of-range page: %+v", pageBeyond)
	}

	// 4. 全榜服务端搜索（忽略大小写，能命中排名 #221 的 DeepTail-Needle-Alpha 并保留真实排名）。
	recSearch, searchPage := getJSON("/v1/leaderboards/usage/today?q=needle&limit=1&page=2", nil)
	if recSearch.Code != http.StatusOK || searchPage.Total != 2 || searchPage.TotalParticipants != totalSeats || searchPage.HasMore || len(searchPage.Entries) != 1 {
		t.Fatalf("unexpected search page: status=%d total=%d tp=%d hasMore=%v entries=%+v", recSearch.Code, searchPage.Total, searchPage.TotalParticipants, searchPage.HasMore, searchPage.Entries)
	}
	if searchPage.Entries[0].ClientID != "15" || searchPage.Entries[0].Rank != 221 || searchPage.Entries[0].DisplayName != "DeepTail-Needle-Alpha" {
		t.Fatalf("deep-tail search hit mismatch: %+v", searchPage.Entries[0])
	}

	// 5. 参数校验错误返回 400 invalid_parameter；非法参数不会污染正常响应。
	for _, bad := range []string{
		"/v1/leaderboards/usage/today?limit=0",
		"/v1/leaderboards/usage/today?limit=501",
		"/v1/leaderboards/usage/today?limit=abc",
		"/v1/leaderboards/usage/today?offset=-1",
		"/v1/leaderboards/usage/today?page=0",
		"/v1/leaderboards/usage/today?page=1&offset=0",
		"/v1/leaderboards/usage/today?limit=10&limit=20",
		"/v1/leaderboards/usage/today?q=" + strings.Repeat("a", 101),
	} {
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, bad, nil))
		if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "invalid_parameter") {
			t.Fatalf("expected 400 on %s, got %d %s", bad, rec.Code, rec.Body.String())
		}
	}

	// 6. O(1) 单席位跨榜汇总接口：既支持排名 #221（15）也支持部分榜单未上榜的 #235（1）。
	recP15 := httptest.NewRecorder()
	router.ServeHTTP(recP15, httptest.NewRequest(http.MethodGet, "/v1/leaderboards/usage/today/participants/15", nil))
	if recP15.Code != http.StatusOK {
		t.Fatalf("participant 15 status=%d body=%s", recP15.Code, recP15.Body.String())
	}
	var sum15 leaderboard.ParticipantSummary
	if err := json.Unmarshal(recP15.Body.Bytes(), &sum15); err != nil {
		t.Fatal(err)
	}
	if sum15.Participant.ClientID != "15" || sum15.Participant.DisplayName != "DeepTail-Needle-Alpha" {
		t.Fatalf("unexpected participant 15 profile: %+v", sum15.Participant)
	}
	if sum15.Standings["usage"] == nil || sum15.Standings["usage"].Rank != 221 || sum15.Standings["cost"] == nil || sum15.Standings["ttft"] == nil {
		t.Fatalf("unexpected participant 15 standings: %+v", sum15.Standings)
	}
	if sum15.ReferenceBoard != "usage" || sum15.ReferenceLeader == nil || sum15.ReferenceLeader.ClientID != "235" || sum15.ReferenceMetrics["usage"] == nil {
		t.Fatalf("unexpected reference leader: %+v %+v", sum15.ReferenceLeader, sum15.ReferenceMetrics)
	}
	if sum15.BoardSummaries["usage"] == nil || sum15.BoardSummaries["usage"].Total != totalSeats {
		t.Fatalf("unexpected board_summaries: %+v", sum15.BoardSummaries)
	}

	// Participant summary ETag -> 304
	pETag := recP15.Header().Get("ETag")
	reqP304 := httptest.NewRequest(http.MethodGet, "/v1/leaderboards/usage/today/participants/15", nil)
	reqP304.Header.Set("If-None-Match", pETag)
	recP304 := httptest.NewRecorder()
	router.ServeHTTP(recP304, reqP304)
	if recP304.Code != http.StatusNotModified || recP304.Body.Len() != 0 {
		t.Fatalf("participant 304 failed: %d len=%d", recP304.Code, recP304.Body.Len())
	}

	// Seat 1 未上 cost/cache/ttft 榜，对应 standings 为 null。
	recP1 := httptest.NewRecorder()
	router.ServeHTTP(recP1, httptest.NewRequest(http.MethodGet, "/v1/leaderboards/usage/today/participants/1", nil))
	if recP1.Code != http.StatusOK {
		t.Fatalf("participant 1 status=%d body=%s", recP1.Code, recP1.Body.String())
	}
	var sum1 leaderboard.ParticipantSummary
	if err := json.Unmarshal(recP1.Body.Bytes(), &sum1); err != nil {
		t.Fatal(err)
	}
	if sum1.Standings["usage"] == nil || sum1.Standings["usage"].Rank != 235 || sum1.Standings["cost"] != nil || sum1.Standings["cache"] != nil || sum1.Standings["ttft"] != nil {
		t.Fatalf("unexpected seat 1 standings: %+v", sum1.Standings)
	}

	// 非法 ID 返回 400；不存在席位返回 404。
	for _, badID := range []string{"0", "-1", "abc", "01"} {
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v1/leaderboards/usage/today/participants/"+badID, nil))
		if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "invalid_parameter") {
			t.Fatalf("bad participant id %q: %d %s", badID, rec.Code, rec.Body.String())
		}
	}
	rec404 := httptest.NewRecorder()
	router.ServeHTTP(rec404, httptest.NewRequest(http.MethodGet, "/v1/leaderboards/usage/today/participants/"+strconv.Itoa(totalSeats+99), nil))
	if rec404.Code != http.StatusNotFound || !strings.Contains(rec404.Body.String(), "participant_not_found") {
		t.Fatalf("missing participant: %d %s", rec404.Code, rec404.Body.String())
	}
}
