package test

import (
	"context"
	"fmt"
	"testing"
	"time"

	"cpa-usage-ranking/internal/leaderboard"
	"cpa-usage-ranking/internal/periods"
	"cpa-usage-ranking/internal/reports"
	"cpa-usage-ranking/internal/statistics"
)

func TestPeriodDataSummaryEvenOddMediansAndParticipantLookup(t *testing.T) {
	reg := registerTestModels(t, `{
		"currency": "USD",
		"price_unit": "per_million_tokens",
		"models": [
			{"model_name": "model-alpha", "alias": [], "prices": {"default": {"input": "5", "output": "25", "cache_read": "0.5", "cache_write": null}}}
		]
	}`)
	modelID := mustModelID(t, reg, "model-alpha")

	// 4 位选手（偶数）：验证 usage BigInt 中位数与 cost half-up 美分中位数、ttft min/max 方向。
	s := snapshot()
	addModelRows(&s, 1, map[int64]reports.Metrics{modelID: {TotalTokens: 9007199254740994, InputTokens: 9007199254740994, CacheReadTokens: 0, RequestCount: 10, SuccessCount: 10, TTFTSamples: 10, TTFTSumMS: 1000}})
	addModelRows(&s, 2, map[int64]reports.Metrics{modelID: {TotalTokens: 4000, InputTokens: 4000, CacheReadTokens: 2000, RequestCount: 10, SuccessCount: 9, TTFTSamples: 10, TTFTSumMS: 2000}})
	addModelRows(&s, 3, map[int64]reports.Metrics{modelID: {TotalTokens: 2000, InputTokens: 2000, CacheReadTokens: 1000, RequestCount: 10, SuccessCount: 8, TTFTSamples: 10, TTFTSumMS: 4000}})
	addModelRows(&s, 4, map[int64]reports.Metrics{modelID: {TotalTokens: 1000, InputTokens: 1000, CacheReadTokens: 100, RequestCount: 10, SuccessCount: 7, TTFTSamples: 10, TTFTSumMS: 8000}})

	pd, err := leaderboard.BuildPeriodWithModels(context.Background(), "today", s, reg, time.Date(2026, 12, 31, 12, 0, 0, 0, time.UTC))
	if err != nil {
		t.Fatal(err)
	}
	usageSummary := pd.Boards[leaderboard.Usage].Summary
	if usageSummary == nil || usageSummary.Total != 4 || usageSummary.LeaderClientID != "1" || usageSummary.MaxMetric != "9007199254740994" || usageSummary.MinMetric != "1000" || usageSummary.MedianMetric != "3000" {
		t.Fatalf("unexpected usage summary: %+v", usageSummary)
	}
	ttftSummary := pd.Boards[leaderboard.TTFT].Summary
	if ttftSummary == nil || ttftSummary.LeaderClientID != "1" || ttftSummary.MinMetric != "100.00" || ttftSummary.MaxMetric != "800.00" || ttftSummary.MedianMetric != "300.00" {
		t.Fatalf("unexpected ttft summary: %+v", ttftSummary)
	}
	ps, ok := pd.ParticipantSummary(4, leaderboard.TTFT)
	if !ok || ps.Standings[leaderboard.TTFT].Rank != 4 || ps.ReferenceLeader == nil || ps.ReferenceLeader.ClientID != "1" {
		t.Fatalf("unexpected participant summary: %+v ok=%v", ps, ok)
	}
	// overall 也可作为参考榜返回完整五维汇总与 ETag。
	overallSummary, ok := pd.ParticipantSummary(4, leaderboard.Overall)
	if !ok || overallSummary.ReferenceBoard != leaderboard.Overall || overallSummary.ReferenceLeader == nil {
		t.Fatalf("unexpected overall reference summary: %+v ok=%v", overallSummary, ok)
	}
	if etag, ok := pd.ParticipantETag(4, leaderboard.Overall); !ok || etag == "" {
		t.Fatalf("missing overall participant etag")
	}
}

func TestPeriodDataDecimalHundredthsMedianFiniteTTFTAndContentETag(t *testing.T) {
	now := time.Date(2026, 12, 31, 12, 0, 0, 0, time.UTC)

	// 1. 精确百分位半入中位数（1.00 与 1.01 -> 1.01，不受 IEEE-754 1.0049999999999999 影响）及极大 TTFT 不溢出为 +Inf。
	s := snapshot()
	s.Rows[1] = reports.Metrics{TotalTokens: 10000, InputTokens: 10000, CacheReadTokens: 100, RequestCount: 10, SuccessCount: 10, TTFTSamples: 1, TTFTSumMS: 1e308}
	s.Rows[2] = reports.Metrics{TotalTokens: 10000, InputTokens: 10000, CacheReadTokens: 101, RequestCount: 10, SuccessCount: 10, TTFTSamples: 1, TTFTSumMS: 1e308}
	s.Profiles[1] = statistics.Profile{DisplayName: "Alice", AvatarID: 1}
	s.Profiles[2] = statistics.Profile{DisplayName: "Bob", AvatarID: 1}

	pd, err := leaderboard.BuildPeriod(context.Background(), "today", s, now)
	if err != nil {
		t.Fatal(err)
	}
	if got := pd.Boards[leaderboard.Cache].Summary.MedianMetric; got != "1.01" {
		t.Fatalf("cache median for 1.00 & 1.01 = %q, want %q", got, "1.01")
	}
	ttftMed := pd.Boards[leaderboard.TTFT].Summary.MedianMetric
	if ttftMed == "" || ttftMed == "+Inf" || ttftMed == "Inf" || ttftMed == "NaN" {
		t.Fatalf("expected finite TTFT median for 1e308 inputs, got %q", ttftMed)
	}

	// 2. 相同 generatedAt 下仅修改非榜首席位昵称，PageETag 与 ParticipantETag 均须变更以防 304 误命中。
	s2 := snapshot()
	s2.Rows[1] = s.Rows[1]
	s2.Rows[2] = s.Rows[2]
	s2.Profiles[1] = statistics.Profile{DisplayName: "Alice", AvatarID: 1}
	s2.Profiles[2] = statistics.Profile{DisplayName: "Bob-Renamed", AvatarID: 1}
	pd2, err := leaderboard.BuildPeriod(context.Background(), "today", s2, now)
	if err != nil {
		t.Fatal(err)
	}
	e1, _ := pd.PageETag(leaderboard.Usage, leaderboard.DefaultPageQuery())
	e2, _ := pd2.PageETag(leaderboard.Usage, leaderboard.DefaultPageQuery())
	if e1 == e2 {
		t.Fatalf("expected PageETag to change when seat display_name changes at same timestamp: %s", e1)
	}
	p1, _ := pd.ParticipantETag(2, leaderboard.Usage)
	p2, _ := pd2.ParticipantETag(2, leaderboard.Usage)
	if p1 == p2 {
		t.Fatalf("expected ParticipantETag to change when seat display_name changes at same timestamp: %s", p1)
	}

	// 3. ApproxBytes 估算应覆盖所有榜单惰性热页 JSON + gzip 缓冲区。
	var totalHot int
	for _, kind := range []string{leaderboard.Overall, leaderboard.Usage, leaderboard.Cost, leaderboard.Cache, leaderboard.Success, leaderboard.TTFT} {
		plain, gz, _, ok, err := pd.DefaultPageEncoded(kind)
		if !ok || err != nil {
			t.Fatalf("DefaultPageEncoded(%s) failed: ok=%v err=%v", kind, ok, err)
		}
		totalHot += len(plain) + len(gz)
	}
	if pd.ApproxBytes < totalHot {
		t.Fatalf("ApproxBytes=%d < retained hot page buffers %d", pd.ApproxBytes, totalHot)
	}
}

func makeBenchmarkSnapshot(n int) statistics.Snapshot {
	s := statistics.Snapshot{
		Kind:      periods.Month,
		Start:     "2026-11-01",
		End:       "2026-12-01",
		Rows:      make(map[int64]reports.Metrics, n),
		ModelRows: make(map[int64]map[int64]reports.Metrics, n),
		Profiles:  make(map[int64]statistics.Profile, n),
	}
	for i := 1; i <= n; i++ {
		id := int64(i)
		tokens := int64(1_000_000 + (i*7919)%500_000_000)
		inp := tokens * 8 / 10
		out := tokens - inp
		cr := inp * int64(30+(i%65)) / 100
		reqs := int64(50 + (i % 500))
		succ := reqs - int64(i%5)
		ttft := float64(reqs) * float64(400+(i%3000))
		lat := ttft * 2.5
		m := reports.Metrics{
			TotalTokens:     tokens,
			InputTokens:     inp,
			OutputTokens:    out,
			CacheReadTokens: cr,
			RequestCount:    reqs,
			SuccessCount:    succ,
			TTFTSamples:     reqs,
			TTFTSumMS:       ttft,
			LatencySamples:  reqs,
			LatencySumMS:    lat,
		}
		s.Rows[id] = m
		s.ModelRows[id] = map[int64]reports.Metrics{int64(1 + (i % 8)): m}
		s.Profiles[id] = statistics.Profile{
			DisplayName:      fmt.Sprintf("Participant-%05d", i),
			AvatarID:         1,
			ReportingClients: []string{"cpa-usage-keeper"},
		}
	}
	return s
}

func BenchmarkBuildPeriod_10k(b *testing.B) {
	s := makeBenchmarkSnapshot(10_000)
	ctx := context.Background()
	now := time.Date(2026, 12, 31, 12, 0, 0, 0, time.UTC)
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		pd, err := leaderboard.BuildPeriod(ctx, "month", s, now)
		if err != nil || len(pd.Boards[leaderboard.Usage].Items) != 10_000 {
			b.Fatalf("unexpected build result: err=%v", err)
		}
	}
}

func BenchmarkQueryPageAndSearch_10k(b *testing.B) {
	s := makeBenchmarkSnapshot(10_000)
	ctx := context.Background()
	pd, err := leaderboard.BuildPeriod(ctx, "month", s, time.Date(2026, 12, 31, 12, 0, 0, 0, time.UTC))
	if err != nil {
		b.Fatal(err)
	}
	// Warm hot page
	if _, _, _, _, err := pd.DefaultPageEncoded(leaderboard.Usage); err != nil {
		b.Fatal(err)
	}
	b.Run("DefaultHotPage", func(b *testing.B) {
		b.ReportAllocs()
		for b.Loop() {
			plain, gz, _, ok, err := pd.DefaultPageEncoded(leaderboard.Usage)
			if !ok || err != nil || len(plain) == 0 || len(gz) == 0 {
				b.Fatal(ok, err)
			}
		}
	})
	b.Run("Page50", func(b *testing.B) {
		b.ReportAllocs()
		q := leaderboard.PageQuery{Offset: 4900, Limit: 100}
		for b.Loop() {
			resp, ok, err := pd.QueryPage(ctx, leaderboard.Usage, q)
			if !ok || err != nil || len(resp.Entries) != 100 {
				b.Fatal(ok, err, len(resp.Entries))
			}
		}
	})
	b.Run("FullBoardSearch", func(b *testing.B) {
		b.ReportAllocs()
		q := leaderboard.PageQuery{Offset: 0, Limit: 100, Query: "0999"}
		for b.Loop() {
			resp, ok, err := pd.QueryPage(ctx, leaderboard.Usage, q)
			if !ok || err != nil || resp.Total == 0 {
				b.Fatal(ok, err, resp.Total)
			}
		}
	})
	b.Run("ParticipantSummaryO1", func(b *testing.B) {
		b.ReportAllocs()
		for b.Loop() {
			sum, ok := pd.ParticipantSummary(9876, leaderboard.Usage)
			if !ok || sum.Standings[leaderboard.Usage] == nil {
				b.Fatal(ok)
			}
		}
	})
}
