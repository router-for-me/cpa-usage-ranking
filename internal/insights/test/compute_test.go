package test

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"

	"cpa-usage-ranking/internal/insights"
	"cpa-usage-ranking/internal/reports"
)

func TestBucketingWeekMonthCrossYearClippedFirstAndOneYear(t *testing.T) {
	ctx := context.Background()
	// today = 2026-01-15（周四），closed_before_day = 2026-01-14。
	// 30d 起点为 2025-12-16（周二）-> 首周桶裁切为 [2025-12-16, 2025-12-21]，跨年周 [2025-12-29, 2026-01-04]，末周 [2026-01-12, 2026-01-15]。
	db := openInsightsDB(t, "2024-01-01", "2026-01-14")
	reg := registerCatalog(t, db, sampleCatalogJSON)
	opusID, _ := reg.CanonicalID("claude-opus")

	// 往首桶首日、跨年两日、昨天和今天写入数据。
	insertSummarizedDay(t, db, "2025-12-16", map[int64]reports.Metrics{
		opusID: {TotalTokens: 100, InputTokens: 60, OutputTokens: 40, RequestCount: 1, SuccessCount: 1},
	})
	insertSummarizedDay(t, db, "2025-12-31", map[int64]reports.Metrics{
		opusID: {TotalTokens: 200, InputTokens: 120, OutputTokens: 80, RequestCount: 2, SuccessCount: 2},
	})
	insertSummarizedDay(t, db, "2026-01-01", map[int64]reports.Metrics{
		opusID: {TotalTokens: 300, InputTokens: 180, OutputTokens: 120, RequestCount: 3, SuccessCount: 3},
	})
	insertSeat(t, db, 1, 1001)
	insertUnsummarizedSeatDay(t, db, "2026-01-14", 1, map[int64]reports.Metrics{
		opusID: {TotalTokens: 400, InputTokens: 240, OutputTokens: 160, RequestCount: 4, SuccessCount: 4},
	})
	insertUnsummarizedSeatDay(t, db, "2026-01-15", 1, map[int64]reports.Metrics{
		opusID: {TotalTokens: 500, InputTokens: 300, OutputTokens: 200, RequestCount: 5, SuccessCount: 5},
	})

	snap, err := insights.ReadSnapshot(ctx, db.Reader, reg, utcTime("2026-01-15T06:00:00Z"))
	if err != nil {
		t.Fatal(err)
	}

	// 1. 30d 按周分桶：验证首桶裁切、周一对齐、跨年周合并与 partial/final。
	qWeek, err := insights.ParseModelsQuery(url.Values{"range": {"30d"}, "granularity": {"week"}})
	if err != nil {
		t.Fatal(err)
	}
	resWeek, err := snap.BuildModels(qWeek)
	if err != nil {
		t.Fatal(err)
	}
	wantWeekStarts := []string{"2025-12-16", "2025-12-22", "2025-12-29", "2026-01-05", "2026-01-12"}
	if strings.Join(resWeek.Starts, ",") != strings.Join(wantWeekStarts, ",") {
		t.Fatalf("week starts = %v, want %v", resWeek.Starts, wantWeekStarts)
	}
	// 跨年周 2025-12-29..2026-01-04 应合并 12-31 (200) + 01-01 (300) = 500。
	if got := strVal(resWeek.Total.TotalTokens[2]); got != "500" {
		t.Fatalf("cross-year week total_tokens = %s, want 500", got)
	}
	// 首桶 [12-16..12-21] 为裁切首桶，应含 100 tokens 且 final=true, partial=false。
	if got := strVal(resWeek.Total.TotalTokens[0]); got != "100" || resWeek.Partial[0] || !resWeek.Final[0] {
		t.Fatalf("first clipped week bucket = tokens:%s partial:%v final:%v", got, resWeek.Partial[0], resWeek.Final[0])
	}
	// 空周 2025-12-22..12-28 应为 "0" 且 final=true。
	if got := strVal(resWeek.Total.TotalTokens[1]); got != "0" || !resWeek.Final[1] {
		t.Fatalf("empty closed week bucket = tokens:%s final:%v", got, resWeek.Final[1])
	}
	// 末周 2026-01-12..01-15 含昨天(400)+今天(500)=900，且 partial=true, final=false。
	lastIdx := len(resWeek.Starts) - 1
	if got := strVal(resWeek.Total.TotalTokens[lastIdx]); got != "900" || !resWeek.Partial[lastIdx] || resWeek.Final[lastIdx] {
		t.Fatalf("last week bucket = tokens:%s partial:%v final:%v", got, resWeek.Partial[lastIdx], resWeek.Final[lastIdx])
	}

	// 2. 30d 按月分桶：首桶裁切为 2025-12-16..2025-12-31，次桶为 2026-01-01..2026-01-15。
	qMonth, err := insights.ParseModelsQuery(url.Values{"range": {"30d"}, "granularity": {"month"}})
	if err != nil {
		t.Fatal(err)
	}
	resMonth, err := snap.BuildModels(qMonth)
	if err != nil {
		t.Fatal(err)
	}
	if len(resMonth.Starts) != 2 || resMonth.Starts[0] != "2025-12-16" || resMonth.Starts[1] != "2026-01-01" {
		t.Fatalf("month starts = %v, want [2025-12-16 2026-01-01]", resMonth.Starts)
	}
	if strVal(resMonth.Total.TotalTokens[0]) != "300" || resMonth.Partial[0] || !resMonth.Final[0] {
		t.Fatalf("first month bucket mismatch: tokens=%s partial=%v final=%v", strVal(resMonth.Total.TotalTokens[0]), resMonth.Partial[0], resMonth.Final[0])
	}
	if strVal(resMonth.Total.TotalTokens[1]) != "1200" || !resMonth.Partial[1] || resMonth.Final[1] {
		t.Fatalf("second month bucket mismatch: tokens=%s partial=%v final=%v", strVal(resMonth.Total.TotalTokens[1]), resMonth.Partial[1], resMonth.Final[1])
	}

	// 3. 30d 按天分桶：昨天 partial=false, final=false；今天 partial=true, final=false；汇总只含完整日（不含今天的 500）。
	qDay, err := insights.ParseModelsQuery(url.Values{"range": {"30d"}})
	if err != nil {
		t.Fatal(err)
	}
	resDay, err := snap.BuildModels(qDay)
	if err != nil {
		t.Fatal(err)
	}
	if len(resDay.Starts) != 31 || resDay.Starts[0] != "2025-12-16" || resDay.Starts[30] != "2026-01-15" {
		t.Fatalf("30d day range = len:%d [%s..%s]", len(resDay.Starts), resDay.Starts[0], resDay.Starts[len(resDay.Starts)-1])
	}
	if resDay.Partial[29] || resDay.Final[29] {
		t.Fatalf("yesterday must be partial=false final=false, got partial=%v final=%v", resDay.Partial[29], resDay.Final[29])
	}
	if !resDay.Partial[30] || resDay.Final[30] {
		t.Fatalf("today must be partial=true final=false, got partial=%v final=%v", resDay.Partial[30], resDay.Final[30])
	}
	// 完整日汇总：100 + 200 + 300 + 400 = 1000（不含今天的 500）。
	if len(resDay.Models) != 1 || resDay.Models[0].Current.TotalTokens != "1000" {
		t.Fatalf("complete-day summary = %+v, want 1000", resDay.Models)
	}

	// 4. 1y 起止日（含跨闰年 2028-02-29）：固定 365 个完整日 + 今天 = 366 天。
	snapLeap, err := insights.ReadSnapshot(ctx, db.Reader, reg, utcTime("2028-03-01T00:00:00Z"))
	if err != nil {
		t.Fatal(err)
	}
	q1yDay, err := insights.ParseModelsQuery(url.Values{"range": {"1y"}, "granularity": {"day"}})
	if err != nil {
		t.Fatal(err)
	}
	res1yDay, err := snapLeap.BuildModels(q1yDay)
	if err != nil {
		t.Fatal(err)
	}
	if len(res1yDay.Starts) != 366 || res1yDay.Starts[0] != "2027-03-02" || res1yDay.Starts[365] != "2028-03-01" {
		t.Fatalf("1y leap day bounds = len:%d [%s..%s], want 366 [2027-03-02..2028-03-01]", len(res1yDay.Starts), res1yDay.Starts[0], res1yDay.Starts[len(res1yDay.Starts)-1])
	}
	// 默认 1y 粒度必须为 week。
	q1yDefault, err := insights.ParseModelsQuery(url.Values{"range": {"1y"}})
	if err != nil || q1yDefault.Granularity != insights.GranularityWeek {
		t.Fatalf("1y default granularity = %q err=%v, want week", q1yDefault.Granularity, err)
	}
}

func TestTopNConservationRankByAndTopAll(t *testing.T) {
	ctx := context.Background()
	db := openInsightsDB(t, "2026-10-01", "2026-12-01")
	reg := registerCatalog(t, db, `{
		"currency": "USD",
		"price_unit": "per_million_tokens",
		"models": [
			{"model_name": "m-tokens",   "alias": [], "prices": {"default": {"input": "0.1", "output": "0.2", "cache_read": "0.01", "cache_write": null}}},
			{"model_name": "m-requests", "alias": [], "prices": {"default": {"input": "1",   "output": "2",   "cache_read": "0.1",  "cache_write": null}}},
			{"model_name": "m-cost",     "alias": [], "prices": {"default": {"input": "50",  "output": "100", "cache_read": "5",    "cache_write": null}}},
			{"model_name": "m-today-only", "alias": [], "prices": {"default": {"input": "10", "output": "20", "cache_read": "1", "cache_write": null}}}
		]
	}`)
	tokID, _ := reg.CanonicalID("m-tokens")
	reqID, _ := reg.CanonicalID("m-requests")
	costID, _ := reg.CanonicalID("m-cost")
	todayOnlyID, _ := reg.CanonicalID("m-today-only")

	// 完整日 2026-11-30：
	// m-tokens:   tokens 最高 (10_000_000)，requests 最低 (10)，cost 约 $1.20
	// m-requests: requests 最高 (500)，tokens 居中 (2_000_000)，cost 约 $3.00
	// m-cost:     cost 最高 (约 $75.00)，tokens 最低 (1_000_000)，requests 居中 (50)
	insertSummarizedDay(t, db, "2026-11-30", map[int64]reports.Metrics{
		tokID: {
			TotalTokens: 10_000_000, InputTokens: 8_000_000, OutputTokens: 2_000_000,
			CacheReadTokens: 0, CacheWriteTokens: 0, ReasoningTokens: 100_000,
			RequestCount: 10, SuccessCount: 9, TTFTSumMS: 100.5, TTFTSamples: 9, LatencySumMS: 900.25, LatencySamples: 9,
		},
		reqID: {
			TotalTokens: 2_000_000, InputTokens: 1_000_000, OutputTokens: 1_000_000,
			CacheReadTokens: 0, CacheWriteTokens: 0, ReasoningTokens: 50_000,
			RequestCount: 500, SuccessCount: 495, TTFTSumMS: 200.25, TTFTSamples: 495, LatencySumMS: 5000.5, LatencySamples: 495,
		},
		costID: {
			TotalTokens: 1_000_000, InputTokens: 500_000, OutputTokens: 500_000,
			CacheReadTokens: 0, CacheWriteTokens: 0, ReasoningTokens: 200_000,
			RequestCount: 50, SuccessCount: 50, TTFTSumMS: 300.125, TTFTSamples: 50, LatencySumMS: 1500.0, LatencySamples: 50,
		},
	})
	// 今天 2026-12-02：m-today-only 突然产生巨量 tokens，但不应影响按完整日排出的前 N。
	insertSeat(t, db, 1, 1001)
	insertUnsummarizedSeatDay(t, db, "2026-12-02", 1, map[int64]reports.Metrics{
		todayOnlyID: {
			TotalTokens: 99_000_000, InputTokens: 90_000_000, OutputTokens: 9_000_000,
			RequestCount: 9999, SuccessCount: 9999, TTFTSumMS: 1000, TTFTSamples: 100, LatencySumMS: 2000, LatencySamples: 100,
		},
	})

	snap, err := insights.ReadSnapshot(ctx, db.Reader, reg, utcTime("2026-12-02T12:00:00Z"))
	if err != nil {
		t.Fatal(err)
	}

	// 验证三种 rank_by 各自的第一名，且 top=2 时 series + other 在每个桶上严格守恒。
	for _, tc := range []struct {
		rankBy string
		want1  string
	}{
		{"tokens", "m-tokens"},
		{"requests", "m-requests"},
		{"cost", "m-cost"},
	} {
		q, err := insights.ParseModelsQuery(url.Values{"range": {"30d"}, "top": {"2"}, "rank_by": {tc.rankBy}})
		if err != nil {
			t.Fatal(err)
		}
		res, err := snap.BuildModels(q)
		if err != nil {
			t.Fatal(err)
		}
		if len(res.Series) != 2 || res.Series[0].Model != tc.want1 {
			t.Fatalf("rank_by=%s: top series = %v, want first=%s", tc.rankBy, []string{res.Series[0].Model, res.Series[1].Model}, tc.want1)
		}
		if res.Other == nil {
			t.Fatalf("rank_by=%s top=2 must include non-null other", tc.rankBy)
		}
		// 对每个桶校验全部 10 个整数指标满足 sum(series) + other == total。
		for i := range res.Starts {
			assertColumnConservation(t, res, i)
		}
		// 今天（最后一桶）m-today-only 的 99_000_000 必须落入 other，且 models[] 仅含完整日有数据的 3 个模型。
		last := len(res.Starts) - 1
		if strVal(res.Other.TotalTokens[last]) != "99000000" || strVal(res.Total.TotalTokens[last]) != "99000000" {
			t.Fatalf("rank_by=%s today spike should land in other: other=%s total=%s", tc.rankBy, strVal(res.Other.TotalTokens[last]), strVal(res.Total.TotalTokens[last]))
		}
		if len(res.Models) != 3 {
			t.Fatalf("models[] must exclude today-only model: got %d (%+v)", len(res.Models), res.Models)
		}
	}

	// top=all：other 必须为 null，且 series 包含 m-today-only，使 sum(series) == total 在今天同样成立。
	qAll, err := insights.ParseModelsQuery(url.Values{"range": {"30d"}, "top": {"all"}})
	if err != nil {
		t.Fatal(err)
	}
	resAll, err := snap.BuildModels(qAll)
	if err != nil {
		t.Fatal(err)
	}
	if resAll.Other != nil {
		t.Fatalf("top=all must return other=null, got %+v", resAll.Other)
	}
	if len(resAll.Series) != 4 {
		t.Fatalf("top=all series len = %d, want 4", len(resAll.Series))
	}
	for i := range resAll.Starts {
		assertColumnConservation(t, resAll, i)
	}
}

func TestNumericTopExcludesTodayOnlyModelsEvenUnderRankByCost(t *testing.T) {
	ctx := context.Background()
	db := openInsightsDB(t, "2026-11-01", "2026-12-01")
	reg := registerCatalog(t, db, sampleCatalogJSON)
	glmID, _ := reg.CanonicalID("glm-5.4")      // 缺价模型，完整日有用量
	opusID, _ := reg.CanonicalID("claude-opus") // 有价格模型，仅今天有用量

	insertSummarizedDay(t, db, "2026-11-30", map[int64]reports.Metrics{
		glmID: {TotalTokens: 500_000, InputTokens: 300_000, OutputTokens: 200_000, RequestCount: 10, SuccessCount: 10},
	})
	insertSeat(t, db, 1, 1001)
	insertUnsummarizedSeatDay(t, db, "2026-12-02", 1, map[int64]reports.Metrics{
		opusID: {TotalTokens: 1_000_000, InputTokens: 600_000, OutputTokens: 400_000, RequestCount: 20, SuccessCount: 20},
	})

	snap, err := insights.ReadSnapshot(ctx, db.Reader, reg, utcTime("2026-12-02T12:00:00Z"))
	if err != nil {
		t.Fatal(err)
	}

	// 1. rank_by=cost&top=1：仅今天出现的有价模型 claude-opus 不得挤掉完整日有用量的缺价模型 glm-5.4。
	qTop1, err := insights.ParseModelsQuery(url.Values{"range": {"30d"}, "rank_by": {"cost"}, "top": {"1"}})
	if err != nil {
		t.Fatal(err)
	}
	resTop1, err := snap.BuildModels(qTop1)
	if err != nil {
		t.Fatal(err)
	}
	if len(resTop1.Series) != 1 || resTop1.Series[0].Model != "glm-5.4" {
		t.Fatalf("rank_by=cost&top=1 series = %+v, want [glm-5.4]", resTop1.Series)
	}
	last := len(resTop1.Starts) - 1
	if strVal(resTop1.Other.TotalTokens[last]) != "1000000" || strVal(resTop1.Total.TotalTokens[last]) != "1000000" {
		t.Fatalf("today-only priced model must land in other: other=%s total=%s",
			strVal(resTop1.Other.TotalTokens[last]), strVal(resTop1.Total.TotalTokens[last]))
	}
	for i := range resTop1.Starts {
		assertColumnConservation(t, resTop1, i)
	}

	// 2. 数字 top 大于完整日模型数（top=10）：仍只选完整日有用量的模型，不包含今天才出现的 claude-opus。
	qTop10, err := insights.ParseModelsQuery(url.Values{"range": {"30d"}, "rank_by": {"cost"}, "top": {"10"}})
	if err != nil {
		t.Fatal(err)
	}
	resTop10, err := snap.BuildModels(qTop10)
	if err != nil {
		t.Fatal(err)
	}
	if len(resTop10.Series) != 1 || resTop10.Series[0].Model != "glm-5.4" {
		t.Fatalf("rank_by=cost&top=10 series = %+v, want only complete-day [glm-5.4]", resTop10.Series)
	}

	// 3. top=all：仍包含今天活跃的 claude-opus，other 为 null，且完整日模型排在前面。
	qAll, err := insights.ParseModelsQuery(url.Values{"range": {"30d"}, "rank_by": {"cost"}, "top": {"all"}})
	if err != nil {
		t.Fatal(err)
	}
	resAll, err := snap.BuildModels(qAll)
	if err != nil {
		t.Fatal(err)
	}
	if resAll.Other != nil || len(resAll.Series) != 2 || resAll.Series[0].Model != "glm-5.4" || resAll.Series[1].Model != "claude-opus" {
		t.Fatalf("rank_by=cost&top=all series=%+v other=%v", resAll.Series, resAll.Other)
	}
	for i := range resAll.Starts {
		assertColumnConservation(t, resAll, i)
	}
}

func assertColumnConservation(t *testing.T, res insights.ModelsResponse, idx int) {
	t.Helper()
	checkCol := func(name string, totalCol []*string, getSeries func(insights.ModelSeries) []*string, otherCol []*string) {
		if totalCol[idx] == nil {
			for _, s := range res.Series {
				if getSeries(s)[idx] != nil {
					t.Fatalf("bucket %d %s: total is null but series %s is %q", idx, name, s.Model, *getSeries(s)[idx])
				}
			}
			if otherCol != nil && otherCol[idx] != nil {
				t.Fatalf("bucket %d %s: total is null but other is %q", idx, name, *otherCol[idx])
			}
			return
		}
		want, err := strconv.ParseInt(*totalCol[idx], 10, 64)
		if err != nil {
			t.Fatalf("bucket %d %s: invalid total %q", idx, name, *totalCol[idx])
		}
		var sum int64
		for _, s := range res.Series {
			v, err := strconv.ParseInt(*getSeries(s)[idx], 10, 64)
			if err != nil {
				t.Fatalf("bucket %d %s: invalid series %s %q", idx, name, s.Model, strVal(getSeries(s)[idx]))
			}
			sum += v
		}
		if otherCol != nil {
			v, err := strconv.ParseInt(*otherCol[idx], 10, 64)
			if err != nil {
				t.Fatalf("bucket %d %s: invalid other %q", idx, name, strVal(otherCol[idx]))
			}
			sum += v
		}
		if sum != want {
			t.Fatalf("bucket %d %s conservation mismatch: sum(series)+other=%d, total=%d", idx, name, sum, want)
		}
	}
	var otherTT, otherIn, otherOut, otherCR, otherCW, otherReas, otherReq, otherSuc, otherTS, otherLS []*string
	if res.Other != nil {
		otherTT = res.Other.TotalTokens
		otherIn = res.Other.InputTokens
		otherOut = res.Other.OutputTokens
		otherCR = res.Other.CacheReadTokens
		otherCW = res.Other.CacheWriteTokens
		otherReas = res.Other.ReasoningTokens
		otherReq = res.Other.RequestCount
		otherSuc = res.Other.SuccessCount
		otherTS = res.Other.TTFTSamples
		otherLS = res.Other.LatencySamples
	}
	checkCol("total_tokens", res.Total.TotalTokens, func(s insights.ModelSeries) []*string { return s.TotalTokens }, otherTT)
	checkCol("input_tokens", res.Total.InputTokens, func(s insights.ModelSeries) []*string { return s.InputTokens }, otherIn)
	checkCol("output_tokens", res.Total.OutputTokens, func(s insights.ModelSeries) []*string { return s.OutputTokens }, otherOut)
	checkCol("cache_read_tokens", res.Total.CacheReadTokens, func(s insights.ModelSeries) []*string { return s.CacheReadTokens }, otherCR)
	checkCol("cache_write_tokens", res.Total.CacheWriteTokens, func(s insights.ModelSeries) []*string { return s.CacheWriteTokens }, otherCW)
	checkCol("reasoning_tokens", res.Total.ReasoningTokens, func(s insights.ModelSeries) []*string { return s.ReasoningTokens }, otherReas)
	checkCol("request_count", res.Total.RequestCount, func(s insights.ModelSeries) []*string { return s.RequestCount }, otherReq)
	checkCol("success_count", res.Total.SuccessCount, func(s insights.ModelSeries) []*string { return s.SuccessCount }, otherSuc)
	checkCol("ttft_samples", res.Total.TTFTSamples, func(s insights.ModelSeries) []*string { return s.TTFTSamples }, otherTS)
	checkCol("latency_samples", res.Total.LatencySamples, func(s insights.ModelSeries) []*string { return s.LatencySamples }, otherLS)
}

func TestDataSinceNullsPreviousCoverageAndPreviousOnlyModels(t *testing.T) {
	ctx := context.Background()
	// today = 2026-12-02, 30d current=[2026-11-02..2026-12-01], previous=[2026-10-03..2026-11-01]。
	// 场景 A：data_since = 2026-11-29（早于 data_since 的日子必须全为 null，且 previous 为 null）。
	dbA := openInsightsDB(t, "2026-11-29", "2026-12-01")
	regA := registerCatalog(t, dbA, sampleCatalogJSON)
	opusA, _ := regA.CanonicalID("claude-opus")
	insertSummarizedDay(t, dbA, "2026-11-30", map[int64]reports.Metrics{
		opusA: {TotalTokens: 1000, InputTokens: 600, OutputTokens: 400, RequestCount: 2, SuccessCount: 2},
	})
	snapA, err := insights.ReadSnapshot(ctx, dbA.Reader, regA, utcTime("2026-12-02T12:00:00Z"))
	if err != nil {
		t.Fatal(err)
	}

	ovA, err := snapA.BuildOverview()
	if err != nil {
		t.Fatal(err)
	}
	if len(ovA.Starts) != 366 || ovA.Starts[0] != "2025-12-02" || ovA.Starts[365] != "2026-12-02" {
		t.Fatalf("overview bounds = len:%d [%s..%s]", len(ovA.Starts), ovA.Starts[0], ovA.Starts[len(ovA.Starts)-1])
	}
	for i, day := range ovA.Starts {
		if day < "2026-11-29" {
			if ovA.Days.TotalTokens[i] != nil || ovA.Days.ModelCount[i] != nil || ovA.Days.Cost[i] != nil || ovA.Days.TTFTSumMS[i] != nil {
				t.Fatalf("overview day %s before data_since must be null, got tokens=%s models=%s cost=%s",
					day, strVal(ovA.Days.TotalTokens[i]), strVal(ovA.Days.ModelCount[i]), strVal(ovA.Days.Cost[i]))
			}
		} else if day == "2026-11-29" {
			// 起始日当天无上报：真实为零（"0" / "0.000" / "0.00"），绝不为 null。
			if strVal(ovA.Days.TotalTokens[i]) != "0" || strVal(ovA.Days.ModelCount[i]) != "0" || strVal(ovA.Days.TTFTSumMS[i]) != "0.000" || strVal(ovA.Days.Cost[i]) != "0.00" {
				t.Fatalf("empty day on data_since must be explicit zero: tokens=%s models=%s ttft=%s cost=%s",
					strVal(ovA.Days.TotalTokens[i]), strVal(ovA.Days.ModelCount[i]), strVal(ovA.Days.TTFTSumMS[i]), strVal(ovA.Days.Cost[i]))
			}
		}
	}

	q30, _ := insights.ParseModelsQuery(url.Values{"range": {"30d"}})
	resA, err := snapA.BuildModels(q30)
	if err != nil {
		t.Fatal(err)
	}
	if len(resA.Models) != 1 || resA.Models[0].Previous != nil {
		t.Fatalf("previous must be null when data_since is after previousStart: %+v", resA.Models)
	}
	// 2026-11-28 在 data_since 之前：total、series、other 对应槽位均为 null。
	for i, day := range resA.Starts {
		if day == "2026-11-28" {
			if resA.Total.TotalTokens[i] != nil || resA.Series[0].TotalTokens[i] != nil || resA.Other.TotalTokens[i] != nil {
				t.Fatalf("day before data_since must be null across total/series/other")
			}
		}
	}

	// 场景 B：data_since 仅晚于 previousStart 一天（2026-10-04 vs previousStart=2026-10-03），
	// 上期覆盖不全时 previous 仍必须为 null，但上期与 data_since 相交日期（2026-10-10）有用量的 gpt-5.4-pro
	// 仍须进入 models[]（current 为零值、previous 为 null），且不得进入 series。
	dbB := openInsightsDB(t, "2026-10-04", "2026-12-01")
	regB := registerCatalog(t, dbB, sampleCatalogJSON)
	opusB, _ := regB.CanonicalID("claude-opus")
	proB, _ := regB.CanonicalID("gpt-5.4-pro")
	insertSummarizedDay(t, dbB, "2026-10-10", map[int64]reports.Metrics{
		proB: {TotalTokens: 500, InputTokens: 300, OutputTokens: 200, RequestCount: 1, SuccessCount: 1},
	})
	insertSummarizedDay(t, dbB, "2026-11-20", map[int64]reports.Metrics{
		opusB: {TotalTokens: 1000, InputTokens: 600, OutputTokens: 400, RequestCount: 2, SuccessCount: 2},
	})
	snapB, err := insights.ReadSnapshot(ctx, dbB.Reader, regB, utcTime("2026-12-02T12:00:00Z"))
	if err != nil {
		t.Fatal(err)
	}
	resB, err := snapB.BuildModels(q30)
	if err != nil {
		t.Fatal(err)
	}
	if len(resB.Models) != 2 {
		t.Fatalf("partial previous coverage models[] len = %d, want 2: %+v", len(resB.Models), resB.Models)
	}
	if resB.Models[0].Model != "claude-opus" || resB.Models[0].Current.TotalTokens != "1000" || resB.Models[0].Previous != nil {
		t.Fatalf("partial previous coverage claude-opus = %+v", resB.Models[0])
	}
	if resB.Models[1].Model != "gpt-5.4-pro" || resB.Models[1].Current.TotalTokens != "0" || resB.Models[1].Current.RequestCount != "0" || resB.Models[1].Previous != nil || strVal(resB.Models[1].FirstSeen) != "2026-10-10" {
		t.Fatalf("partial previous coverage previous-only gpt-5.4-pro = %+v", resB.Models[1])
	}
	if len(resB.Series) != 1 || resB.Series[0].Model != "claude-opus" {
		t.Fatalf("previous-only model must not enter series: %+v", resB.Series)
	}

	// 场景 C：data_since == previousStart（2026-10-03）刚好完整覆盖上期：
	// 仅在上期活跃的 gpt-5.4-pro 必须进入 models[]，且 current 全为 "0"，previous 为非空真实值。
	if _, err := dbB.Writer.Exec(`UPDATE insights_state SET since_day = '2026-10-03' WHERE id = 1`); err != nil {
		t.Fatal(err)
	}
	snapC, err := insights.ReadSnapshot(ctx, dbB.Reader, regB, utcTime("2026-12-02T12:00:00Z"))
	if err != nil {
		t.Fatal(err)
	}
	resC, err := snapC.BuildModels(q30)
	if err != nil {
		t.Fatal(err)
	}
	if len(resC.Models) != 2 {
		t.Fatalf("models[] union len = %d, want 2: %+v", len(resC.Models), resC.Models)
	}
	if resC.Models[0].Model != "claude-opus" || resC.Models[0].Previous == nil || resC.Models[0].Previous.TotalTokens != "0" {
		t.Fatalf("claude-opus current-only summary = %+v", resC.Models[0])
	}
	if resC.Models[1].Model != "gpt-5.4-pro" || resC.Models[1].Current.TotalTokens != "0" || resC.Models[1].Previous == nil || resC.Models[1].Previous.TotalTokens != "500" {
		t.Fatalf("gpt-5.4-pro previous-only summary = %+v", resC.Models[1])
	}
	if strVal(resC.Models[1].FirstSeen) != "2026-10-10" {
		t.Fatalf("gpt-5.4-pro first_seen = %s, want 2026-10-10", strVal(resC.Models[1].FirstSeen))
	}
}

func TestModelResolutionAliasesHistoricalDeepSeekAndMissingPrices(t *testing.T) {
	ctx := context.Background()
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("cannot resolve test path")
	}
	catalogPath := filepath.Join(filepath.Dir(thisFile), "..", "..", "..", "config", "models.json")
	rawCatalog, err := os.ReadFile(catalogPath)
	if err != nil {
		t.Fatalf("read shipped models.json: %v", err)
	}

	// 1. 新库（models 表中只有当前规范名 deepseek-v4.1-flash，没有历史规范名 deepseek-v4-flash）：
	//    查询 deepseek-v4-flash（不区分大小写）应通过目录别名解析到 deepseek-v4.1-flash。
	dbFresh := openInsightsDB(t, "2026-11-29", "2026-12-01")
	regFresh := registerCatalog(t, dbFresh, string(rawCatalog))
	ds41ID, ok := regFresh.CanonicalID("deepseek-v4.1-flash")
	if !ok {
		t.Fatal("shipped catalog missing deepseek-v4.1-flash")
	}
	proID, ok := regFresh.CanonicalID("gpt-5.4-pro")
	if !ok {
		t.Fatal("shipped catalog missing gpt-5.4-pro")
	}
	glmUnpricedID, ok := regFresh.CanonicalID("glm-5.4")
	if !ok {
		t.Fatal("shipped catalog missing glm-5.4")
	}

	insertSummarizedDay(t, dbFresh, "2026-11-30", map[int64]reports.Metrics{
		ds41ID: {
			TotalTokens: 1_500_000, InputTokens: 1_000_000, OutputTokens: 500_000,
			CacheReadTokens: 1_000_000, RequestCount: 10, SuccessCount: 10,
		},
		proID: {
			TotalTokens: 1_100_000, InputTokens: 1_000_000, OutputTokens: 100_000,
			CacheReadTokens: 600_000, RequestCount: 5, SuccessCount: 5,
		},
		glmUnpricedID: {
			TotalTokens: 500_000, InputTokens: 400_000, OutputTokens: 100_000,
			CacheReadTokens: 200_000, RequestCount: 4, SuccessCount: 4,
		},
	})

	snapFresh, err := insights.ReadSnapshot(ctx, dbFresh.Reader, regFresh, utcTime("2026-12-02T12:00:00Z"))
	if err != nil {
		t.Fatal(err)
	}
	id, name, found := snapFresh.ResolveModel("DeepSeek-V4-Flash")
	if !found || id != ds41ID || name != "deepseek-v4.1-flash" {
		t.Fatalf("fresh DB alias resolve deepseek-v4-flash = (%d, %q, %v), want (%d, deepseek-v4.1-flash, true)", id, name, found, ds41ID)
	}
	if _, _, found := snapFresh.ResolveModel("nonexistent-model-xyz"); found {
		t.Fatal("unknown model should not resolve")
	}

	// 验证真实 shipped models.json 下的花费与缓存节省口径：
	// - gpt-5.4-pro: input=30, output=180, cache_read=null -> cost=48.00，cache_savings 必须为 null！
	// - deepseek-v4.1-flash: input=0.3, output=1.2, cache_read=0.006 -> cost = 1M*0.006 + 0.5M*1.2 = $0.606 -> "0.61",
	//   cache_savings = 1M * (0.3 - 0.006) / 1M = $0.294 -> "0.29"
	// - glm-5.4: 全缺价 -> cost=null, cache_savings=null；但全站 total.cost 仍合计已定价模型（48.00 + 0.606 = 48.61）。
	q30, _ := insights.ParseModelsQuery(url.Values{"range": {"30d"}})
	resFresh, err := snapFresh.BuildModels(q30)
	if err != nil {
		t.Fatal(err)
	}
	byModel := make(map[string]insights.ModelSummary, len(resFresh.Models))
	for _, m := range resFresh.Models {
		byModel[m.Model] = m
	}
	if strVal(byModel["gpt-5.4-pro"].Cost) != "48.00" || byModel["gpt-5.4-pro"].CacheSavings != nil {
		t.Fatalf("gpt-5.4-pro cost=%s cache_savings=%s, want cost=48.00 cache_savings=null",
			strVal(byModel["gpt-5.4-pro"].Cost), strVal(byModel["gpt-5.4-pro"].CacheSavings))
	}
	if strVal(byModel["deepseek-v4.1-flash"].Cost) != "0.61" || strVal(byModel["deepseek-v4.1-flash"].CacheSavings) != "0.29" {
		t.Fatalf("deepseek-v4.1-flash cost=%s cache_savings=%s, want 0.61 / 0.29",
			strVal(byModel["deepseek-v4.1-flash"].Cost), strVal(byModel["deepseek-v4.1-flash"].CacheSavings))
	}
	if byModel["glm-5.4"].Cost != nil || byModel["glm-5.4"].CacheSavings != nil {
		t.Fatalf("glm-5.4 must have null cost and cache_savings: %+v", byModel["glm-5.4"])
	}
	// 检查 2026-11-30 当天 total.cost = 48.00 + 0.606 = 48.606 -> "48.61"。
	for i, day := range resFresh.Starts {
		if day == "2026-11-30" && strVal(resFresh.Total.Cost[i]) != "48.61" {
			t.Fatalf("2026-11-30 total.cost = %s, want 48.61", strVal(resFresh.Total.Cost[i]))
		}
	}

	// 2. 历史库：models 表中同时存在历史规范名 deepseek-v4-flash 与新规范名 deepseek-v4.1-flash。
	//    按 §3.5，必须先匹配 models 表的规范名，返回历史行（且因已从目录降级为别名，历史 ID 无定价，cost/cache_savings 为 null）。
	var oldFlashID int64
	if err := dbFresh.Writer.QueryRow(`INSERT INTO models(model_name) VALUES('deepseek-v4-flash') RETURNING id`).Scan(&oldFlashID); err != nil {
		t.Fatal(err)
	}
	insertSummarizedDay(t, dbFresh, "2026-11-29", map[int64]reports.Metrics{
		oldFlashID: {TotalTokens: 7777, InputTokens: 5000, OutputTokens: 2777, RequestCount: 3, SuccessCount: 3},
	})
	snapHist, err := insights.ReadSnapshot(ctx, dbFresh.Reader, regFresh, utcTime("2026-12-02T12:00:00Z"))
	if err != nil {
		t.Fatal(err)
	}
	hid, hname, hfound := snapHist.ResolveModel("DeepSeek-V4-Flash")
	if !hfound || hid != oldFlashID || hname != "deepseek-v4-flash" {
		t.Fatalf("historical canonical deepseek-v4-flash must match models table first: got (%d, %q, %v), want (%d, deepseek-v4-flash, true)",
			hid, hname, hfound, oldFlashID)
	}
	dq, _ := insights.ParseModelDetailQuery(url.Values{"range": {"30d"}})
	detail, err := snapHist.BuildModelDetail(hid, hname, dq)
	if err != nil {
		t.Fatal(err)
	}
	if detail.Model != "deepseek-v4-flash" || detail.Current.TotalTokens != "7777" || detail.Cost != nil || detail.CacheSavings != nil {
		t.Fatalf("historical model detail = %+v", detail)
	}
}

func TestCellLimitUsesReturnedSeriesCountNotTotalModelCount(t *testing.T) {
	ctx := context.Background()
	db := openInsightsDB(t, "2025-01-01", "2026-12-01")

	// 构造 150 个活跃模型，在 1y + day（366 桶）下：
	// - top=all: 366 * (150 + 1) = 55,266 > 50,000 -> 必须拒绝（ErrCellLimitExceeded / ErrInvalidParameter）。
	// - top=10:  366 * (10 + 2)  = 4,392  <= 50,000 -> 必须放行，不能因总模型数 150 误拒。
	// - top=all + week: 53 * 151 = 8,003  <= 50,000 -> 必须放行。
	var b strings.Builder
	b.WriteString(`{"currency":"USD","price_unit":"per_million_tokens","models":[`)
	for i := range 150 {
		if i > 0 {
			b.WriteByte(',')
		}
		fmt.Fprintf(&b, `{"model_name":"model-%03d","alias":[],"prices":{"default":{"input":"1","output":"2","cache_read":"0.1","cache_write":null}}}`, i)
	}
	b.WriteString(`]}`)
	reg := registerCatalog(t, db, b.String())

	dayModels := make(map[int64]reports.Metrics, 150)
	for i := range 150 {
		id, _ := reg.CanonicalID(fmt.Sprintf("model-%03d", i))
		dayModels[id] = reports.Metrics{TotalTokens: int64(1000 + i), InputTokens: 600, OutputTokens: int64(400 + i), RequestCount: 1, SuccessCount: 1}
	}
	insertSummarizedDay(t, db, "2026-11-30", dayModels)

	snap, err := insights.ReadSnapshot(ctx, db.Reader, reg, utcTime("2026-12-02T12:00:00Z"))
	if err != nil {
		t.Fatal(err)
	}

	qAllDay, _ := insights.ParseModelsQuery(url.Values{"range": {"1y"}, "granularity": {"day"}, "top": {"all"}})
	if _, err := snap.BuildModels(qAllDay); !errors.Is(err, insights.ErrCellLimitExceeded) || !errors.Is(err, insights.ErrInvalidParameter) {
		t.Fatalf("1y+day+top=all with 150 models: err = %v, want ErrCellLimitExceeded", err)
	}
	if exceeded, err := snap.ModelsExceedsCellLimit(qAllDay); err != nil || !exceeded {
		t.Fatalf("ModelsExceedsCellLimit(1y+day+top=all) = (%v, %v), want (true, nil)", exceeded, err)
	}

	qTop10Day, _ := insights.ParseModelsQuery(url.Values{"range": {"1y"}, "granularity": {"day"}, "top": {"10"}})
	resTop10, err := snap.BuildModels(qTop10Day)
	if err != nil {
		t.Fatalf("1y+day+top=10 must not be rejected by total model count: %v", err)
	}
	if len(resTop10.Series) != 10 || len(resTop10.Starts) != 366 || len(resTop10.Models) != 150 {
		t.Fatalf("unexpected 1y+day+top=10 sizes: series=%d starts=%d models=%d", len(resTop10.Series), len(resTop10.Starts), len(resTop10.Models))
	}

	qAllWeek, _ := insights.ParseModelsQuery(url.Values{"range": {"1y"}, "granularity": {"week"}, "top": {"all"}})
	resAllWeek, err := snap.BuildModels(qAllWeek)
	if err != nil {
		t.Fatalf("1y+week+top=all must pass cell limit: %v", err)
	}
	if len(resAllWeek.Series) != 150 || resAllWeek.Other != nil {
		t.Fatalf("unexpected 1y+week+top=all output: series=%d other=%v", len(resAllWeek.Series), resAllWeek.Other)
	}
}

func TestParseQueryValidation(t *testing.T) {
	// 默认值检查。
	q, err := insights.ParseModelsQuery(url.Values{"ignored": {"anything"}})
	if err != nil {
		t.Fatal(err)
	}
	if q.Range != "30d" || q.Granularity != "day" || q.Top.All || q.Top.N != 10 || q.RankBy != "tokens" {
		t.Fatalf("unexpected default query: %+v", q)
	}
	// 边界合法值。
	for _, valid := range []url.Values{
		{"range": {"30d"}, "granularity": {"day"}, "top": {"1"}, "rank_by": {"tokens"}},
		{"range": {"90d"}, "granularity": {"month"}, "top": {"50"}, "rank_by": {"requests"}},
		{"range": {"1y"}, "top": {"all"}, "rank_by": {"cost"}},
	} {
		if _, err := insights.ParseModelsQuery(valid); err != nil {
			t.Fatalf("valid query %v rejected: %v", valid, err)
		}
	}
	// 非法参数组合。
	invalidCases := []url.Values{
		{"range": {"7d"}},
		{"range": {"all"}},
		{"range": {""}},
		{"range": {"30d", "90d"}},
		{"granularity": {"hour"}},
		{"granularity": {"year"}},
		{"top": {"0"}},
		{"top": {"-1"}},
		{"top": {"51"}},
		{"top": {"010"}},
		{"top": {"+10"}},
		{"top": {"ALL"}},
		{"top": {""}},
		{"rank_by": {"latency"}},
		{"rank_by": {""}},
	}
	for _, bad := range invalidCases {
		if _, err := insights.ParseModelsQuery(bad); !errors.Is(err, insights.ErrInvalidParameter) {
			t.Fatalf("invalid query %v: err = %v, want ErrInvalidParameter", bad, err)
		}
	}
	for _, bad := range []url.Values{{"range": {"7d"}}, {"granularity": {"quarter"}}} {
		if _, err := insights.ParseModelDetailQuery(bad); !errors.Is(err, insights.ErrInvalidParameter) {
			t.Fatalf("invalid model detail query %v: err = %v, want ErrInvalidParameter", bad, err)
		}
	}
}

func TestNonUSDCatalogProducesNullCostsAndOnlyUnpricedDayReturnsNullTotalCost(t *testing.T) {
	ctx := context.Background()
	// 1. 非 USD 目录：全部花费与缓存节省为 null。
	dbEUR := openInsightsDB(t, "2026-11-29", "2026-12-01")
	regEUR := registerCatalog(t, dbEUR, `{
		"currency": "EUR",
		"price_unit": "per_million_tokens",
		"models": [{"model_name": "alpha", "alias": [], "prices": {"default": {"input": "5", "output": "25", "cache_read": "0.5", "cache_write": null}}}]
	}`)
	alphaID, _ := regEUR.CanonicalID("alpha")
	insertSummarizedDay(t, dbEUR, "2026-11-30", map[int64]reports.Metrics{
		alphaID: {TotalTokens: 1_000_000, InputTokens: 800_000, OutputTokens: 200_000, CacheReadTokens: 400_000, RequestCount: 10, SuccessCount: 10},
	})
	snapEUR, err := insights.ReadSnapshot(ctx, dbEUR.Reader, regEUR, utcTime("2026-12-02T12:00:00Z"))
	if err != nil {
		t.Fatal(err)
	}
	ovEUR, err := snapEUR.BuildOverview()
	if err != nil {
		t.Fatal(err)
	}
	for i, d := range ovEUR.Starts {
		if d >= "2026-11-29" && ovEUR.Days.Cost[i] != nil {
			t.Fatalf("EUR catalog overview cost on %s = %s, want null", d, *ovEUR.Days.Cost[i])
		}
	}
	q30, _ := insights.ParseModelsQuery(url.Values{"range": {"30d"}})
	resEUR, err := snapEUR.BuildModels(q30)
	if err != nil {
		t.Fatal(err)
	}
	if len(resEUR.Models) != 1 || resEUR.Models[0].Cost != nil || resEUR.Models[0].CacheSavings != nil {
		t.Fatalf("EUR catalog model cost/savings must be null: %+v", resEUR.Models)
	}

	// 2. USD 目录但当天仅有缺价模型 glm-5.4 产生用量：全站当天 cost 为 null（不能伪报 "0.00"）。
	dbUnpriced := openInsightsDB(t, "2026-11-29", "2026-12-01")
	regUnpriced := registerCatalog(t, dbUnpriced, sampleCatalogJSON)
	glmID, _ := regUnpriced.CanonicalID("glm-5.4")
	insertSummarizedDay(t, dbUnpriced, "2026-11-30", map[int64]reports.Metrics{
		glmID: {TotalTokens: 500_000, InputTokens: 300_000, OutputTokens: 200_000, RequestCount: 5, SuccessCount: 5},
	})
	snapUnpriced, err := insights.ReadSnapshot(ctx, dbUnpriced.Reader, regUnpriced, utcTime("2026-12-02T12:00:00Z"))
	if err != nil {
		t.Fatal(err)
	}
	ovUnpriced, err := snapUnpriced.BuildOverview()
	if err != nil {
		t.Fatal(err)
	}
	for i, d := range ovUnpriced.Starts {
		if d == "2026-11-30" && ovUnpriced.Days.Cost[i] != nil {
			t.Fatalf("unpriced-only active day cost = %s, want null", *ovUnpriced.Days.Cost[i])
		}
		if d == "2026-11-29" && strVal(ovUnpriced.Days.Cost[i]) != "0.00" {
			t.Fatalf("zero-usage day on USD catalog cost = %s, want 0.00", strVal(ovUnpriced.Days.Cost[i]))
		}
	}
}

func TestUnroundedCostAcrossBucketsPartialDataSinceBucketAndZeroUsageModelDetail(t *testing.T) {
	ctx := context.Background()
	// today = 2026-12-06（周日），data_since = 2026-12-03（周四），closed_before_day = 2026-12-05。
	// 周桶 [2026-11-30..2026-12-06] 跨越 data_since：11-30..12-02 在 data_since 之前，12-03..12-06 在 data_since 之后 -> 必须汇总 12-03..12-06 而非 null。
	db := openInsightsDB(t, "2026-12-03", "2026-12-05")
	reg := registerCatalog(t, db, sampleCatalogJSON)
	opusID, _ := reg.CanonicalID("claude-opus")
	proID, _ := reg.CanonicalID("gpt-5.4-pro")

	// claude-opus 单日 800 input tokens * $5/1M = $0.004 -> 单日格式化 "0.00"，两天未舍入累加为 $0.008 -> 周桶与完整日合计 "0.01"。
	insertSummarizedDay(t, db, "2026-12-03", map[int64]reports.Metrics{
		opusID: {TotalTokens: 800, InputTokens: 800, RequestCount: 1, SuccessCount: 1},
	})
	insertSummarizedDay(t, db, "2026-12-04", map[int64]reports.Metrics{
		opusID: {TotalTokens: 800, InputTokens: 800, RequestCount: 1, SuccessCount: 1},
	})

	snap, err := insights.ReadSnapshot(ctx, db.Reader, reg, utcTime("2026-12-06T12:00:00Z"))
	if err != nil {
		t.Fatal(err)
	}

	// 按周分桶：早于 data_since 的整周为 null；跨越 data_since 的本周桶应汇总 12-03+12-04 = 1600 tokens，未舍入花费 $0.008 -> "0.01"。
	qWeek, _ := insights.ParseModelsQuery(url.Values{"range": {"30d"}, "granularity": {"week"}})
	resWeek, err := snap.BuildModels(qWeek)
	if err != nil {
		t.Fatal(err)
	}
	if resWeek.Total.TotalTokens[0] != nil {
		t.Fatalf("week entirely before data_since must be null, got %s", *resWeek.Total.TotalTokens[0])
	}
	last := len(resWeek.Starts) - 1
	if resWeek.Starts[last] != "2026-11-30" {
		t.Fatalf("last week start = %s, want 2026-11-30", resWeek.Starts[last])
	}
	if strVal(resWeek.Total.TotalTokens[last]) != "1600" || strVal(resWeek.Total.Cost[last]) != "0.01" {
		t.Fatalf("partial-data_since week bucket = tokens:%s cost:%s, want 1600 / 0.01",
			strVal(resWeek.Total.TotalTokens[last]), strVal(resWeek.Total.Cost[last]))
	}
	if len(resWeek.Models) != 1 || strVal(resWeek.Models[0].Cost) != "0.01" {
		t.Fatalf("unrounded multi-day model cost = %+v, want 0.01", resWeek.Models)
	}

	// 单模型详情：gpt-5.4-pro 存在于目录但零用量 -> first_seen=null, current 全零, cost="0.00", cache_savings=null。
	dq, _ := insights.ParseModelDetailQuery(url.Values{"range": {"30d"}})
	detail, err := snap.BuildModelDetail(proID, "gpt-5.4-pro", dq)
	if err != nil {
		t.Fatal(err)
	}
	if detail.FirstSeen != nil || detail.Current.TotalTokens != "0" || detail.Previous != nil || strVal(detail.Cost) != "0.00" || detail.CacheSavings != nil {
		t.Fatalf("zero-usage model detail = %+v", detail)
	}

	// ETag 规范化等价检查（默认参数与显式写出默认值应产生同一弱 ETag）与目录调价变化检查。
	qDefault, _ := insights.ParseModelsQuery(nil)
	qExplicit, _ := insights.ParseModelsQuery(url.Values{"range": {"30d"}, "granularity": {"day"}, "top": {"10"}, "rank_by": {"tokens"}})
	etag1 := snap.ModelsETag(qDefault)
	etag2 := snap.ModelsETag(qExplicit)
	if !strings.HasPrefix(etag1, `W/"`) || !strings.HasSuffix(etag1, `"`) || etag1 != etag2 {
		t.Fatalf("weak ETag normalization mismatch: %q vs %q", etag1, etag2)
	}
	regUpdated := registerCatalog(t, db, `{
		"currency": "USD",
		"price_unit": "per_million_tokens",
		"models": [
			{"model_name": "claude-opus", "alias": ["opus-latest"], "prices": {"default": {"input": "6", "output": "25", "cache_read": "0.5", "cache_write": "6.25"}}},
			{"model_name": "gpt-5.4-pro", "alias": ["gpt-5.4-pro-2026-03-05"], "prices": {"default": {"input": "30", "output": "180", "cache_read": null, "cache_write": null}}},
			{"model_name": "glm-5.4", "alias": [], "prices": {"default": {"input": null, "output": null, "cache_read": null, "cache_write": null}}}
		]
	}`)
	snapUpdated, err := insights.ReadSnapshot(ctx, db.Reader, regUpdated, utcTime("2026-12-06T12:00:00Z"))
	if err != nil {
		t.Fatal(err)
	}
	if snapUpdated.ModelsETag(qDefault) == etag1 {
		t.Fatalf("ETag must change when catalog pricing changes: %q", etag1)
	}
}
