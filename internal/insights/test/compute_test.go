package test

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"cpa-usage-ranking/internal/insights"
	"cpa-usage-ranking/internal/reports"
)

func TestBucketingDayAndWeekMondayStartCrossYearAndLeapYear(t *testing.T) {
	ctx := context.Background()
	// today = 2026-01-15（周四），closed_before_day = 2026-01-14。
	// - day：最近 30 个完整日 + 今天 = 31 桶，[2025-12-16 .. 2026-01-15]。
	// - week：最近 52 个完整周 + 本周 = 53 桶，首桶从 2025-01-13（周一）起，末桶 2026-01-12（周一），无截断首桶。
	db := openInsightsDB(t, "2024-01-01", "2026-01-14")
	reg := registerCatalog(t, db, sampleCatalogJSON)
	alphaID, _ := reg.CanonicalID("model-alpha")

	// 往 53 周首桶周一、30 天首日、跨年两日、昨天和今天写入数据。
	insertSummarizedDay(t, db, "2025-01-13", map[int64]reports.Metrics{
		alphaID: {TotalTokens: 50, InputTokens: 30, OutputTokens: 20, RequestCount: 1, SuccessCount: 1},
	})
	insertSummarizedDay(t, db, "2025-12-16", map[int64]reports.Metrics{
		alphaID: {TotalTokens: 100, InputTokens: 60, OutputTokens: 40, RequestCount: 1, SuccessCount: 1},
	})
	insertSummarizedDay(t, db, "2025-12-31", map[int64]reports.Metrics{
		alphaID: {TotalTokens: 200, InputTokens: 120, OutputTokens: 80, RequestCount: 2, SuccessCount: 2},
	})
	insertSummarizedDay(t, db, "2026-01-01", map[int64]reports.Metrics{
		alphaID: {TotalTokens: 300, InputTokens: 180, OutputTokens: 120, RequestCount: 3, SuccessCount: 3},
	})
	insertSeat(t, db, 1, 1001)
	insertUnsummarizedSeatDay(t, db, "2026-01-14", 1, map[int64]reports.Metrics{
		alphaID: {TotalTokens: 400, InputTokens: 240, OutputTokens: 160, RequestCount: 4, SuccessCount: 4},
	})
	insertUnsummarizedSeatDay(t, db, "2026-01-15", 1, map[int64]reports.Metrics{
		alphaID: {TotalTokens: 500, InputTokens: 300, OutputTokens: 200, RequestCount: 5, SuccessCount: 5},
	})

	snap, err := insights.ReadSnapshot(ctx, db.Reader, reg, utcTime("2026-01-15T06:00:00Z"))
	if err != nil {
		t.Fatal(err)
	}

	// 1. granularity=week：53 个桶，每个桶都从 UTC 周一开始，跨年周合并，previous 恒为 null。
	qWeek, err := insights.ParseModelsQuery(url.Values{"granularity": {"week"}})
	if err != nil {
		t.Fatal(err)
	}
	resWeek, err := snap.BuildModels(qWeek)
	if err != nil {
		t.Fatal(err)
	}
	if resWeek.Granularity != insights.GranularityWeek {
		t.Fatalf("week granularity echo = %q, want week", resWeek.Granularity)
	}
	if len(resWeek.Starts) != 53 {
		t.Fatalf("week bucket count = %d, want 53", len(resWeek.Starts))
	}
	if resWeek.Starts[0] != "2025-01-13" || resWeek.Starts[52] != "2026-01-12" {
		t.Fatalf("week bounds = [%s .. %s], want [2025-01-13 .. 2026-01-12]", resWeek.Starts[0], resWeek.Starts[52])
	}
	for i, start := range resWeek.Starts {
		d, err := time.Parse("2006-01-02", start)
		if err != nil || d.Weekday() != time.Monday {
			t.Fatalf("week bucket %d start %q is not a UTC Monday (weekday=%v, err=%v)", i, start, d.Weekday(), err)
		}
		if i > 0 {
			prev, _ := time.Parse("2006-01-02", resWeek.Starts[i-1])
			if !prev.AddDate(0, 0, 7).Equal(d) {
				t.Fatalf("week bucket %d start %s is not 7 days after %s", i, start, resWeek.Starts[i-1])
			}
		}
	}
	// 首桶 [2025-01-13..2025-01-19]（完整周一桶）含 50 tokens 且 final=true, partial=false。
	if got := strVal(resWeek.Total.TotalTokens[0]); got != "50" || resWeek.Partial[0] || !resWeek.Final[0] {
		t.Fatalf("first week bucket = tokens:%s partial:%v final:%v", got, resWeek.Partial[0], resWeek.Final[0])
	}
	// 跨年周 2025-12-29..2026-01-04（倒数第 3 桶，索引 50）合并 12-31 (200) + 01-01 (300) = 500。
	if resWeek.Starts[50] != "2025-12-29" || strVal(resWeek.Total.TotalTokens[50]) != "500" || !resWeek.Final[50] {
		t.Fatalf("cross-year week bucket[50] = start:%s tokens:%s final:%v, want 2025-12-29 / 500 / true",
			resWeek.Starts[50], strVal(resWeek.Total.TotalTokens[50]), resWeek.Final[50])
	}
	// 空周 2025-12-22..12-28（索引 49）应为 "0" 且 final=true。
	if resWeek.Starts[49] != "2025-12-22" || strVal(resWeek.Total.TotalTokens[49]) != "0" || !resWeek.Final[49] {
		t.Fatalf("empty closed week bucket[49] = start:%s tokens:%s final:%v",
			resWeek.Starts[49], strVal(resWeek.Total.TotalTokens[49]), resWeek.Final[49])
	}
	// 末周 2026-01-12..01-15（索引 52）含昨天(400)+今天(500)=900，且 partial=true, final=false。
	if got := strVal(resWeek.Total.TotalTokens[52]); got != "900" || !resWeek.Partial[52] || resWeek.Final[52] {
		t.Fatalf("last week bucket = tokens:%s partial:%v final:%v", got, resWeek.Partial[52], resWeek.Final[52])
	}
	// 本期汇总含今天的 500，week 粒度不提供环比。
	if len(resWeek.Models) != 1 || resWeek.Models[0].Current.TotalTokens != "1550" || resWeek.Models[0].CurrentComplete != nil || resWeek.Models[0].Previous != nil {
		t.Fatalf("week models summary = %+v, want current=1550 current_complete=previous=nil", resWeek.Models)
	}
	dqWeek, _ := insights.ParseModelDetailQuery(url.Values{"granularity": {"week"}})
	detailWeek, err := snap.BuildModelDetail(alphaID, "model-alpha", dqWeek)
	if err != nil {
		t.Fatal(err)
	}
	if len(detailWeek.Starts) != 53 || detailWeek.Current.TotalTokens != "1550" || detailWeek.CurrentComplete != nil || detailWeek.Previous != nil {
		t.Fatalf("week model detail = starts:%d current:%s previous:%+v", len(detailWeek.Starts), detailWeek.Current.TotalTokens, detailWeek.Previous)
	}

	// 2. granularity=day（默认）：31 个桶，昨天 partial=false final=false，今天 partial=true final=false，有环比。
	qDay, err := insights.ParseModelsQuery(nil)
	if err != nil {
		t.Fatal(err)
	}
	resDay, err := snap.BuildModels(qDay)
	if err != nil {
		t.Fatal(err)
	}
	if resDay.Granularity != insights.GranularityDay {
		t.Fatalf("day granularity echo = %q, want day", resDay.Granularity)
	}
	if len(resDay.Starts) != 31 || resDay.Starts[0] != "2025-12-16" || resDay.Starts[30] != "2026-01-15" {
		t.Fatalf("day range = len:%d [%s..%s]", len(resDay.Starts), resDay.Starts[0], resDay.Starts[len(resDay.Starts)-1])
	}
	if resDay.Partial[29] || resDay.Final[29] {
		t.Fatalf("yesterday must be partial=false final=false, got partial=%v final=%v", resDay.Partial[29], resDay.Final[29])
	}
	if !resDay.Partial[30] || resDay.Final[30] {
		t.Fatalf("today must be partial=true final=false, got partial=%v final=%v", resDay.Partial[30], resDay.Final[30])
	}
	// data_since 完整覆盖上期，环比仅用本期完整日的 1000，不含今天的 500。
	if len(resDay.Models) != 1 || resDay.Models[0].Current.TotalTokens != "1500" ||
		resDay.Models[0].CurrentComplete == nil || resDay.Models[0].CurrentComplete.TotalTokens != "1000" ||
		resDay.Models[0].Previous == nil || resDay.Models[0].Previous.TotalTokens != "0" {
		t.Fatalf("day summary = %+v, want current=1500 current_complete=1000 previous=0", resDay.Models)
	}
	detailDay, err := snap.BuildModelDetail(alphaID, "model-alpha", insights.ModelDetailQuery{Granularity: insights.GranularityDay})
	if err != nil {
		t.Fatal(err)
	}
	if detailDay.Current != resDay.Models[0].Current || detailDay.CurrentComplete == nil || *detailDay.CurrentComplete != *resDay.Models[0].CurrentComplete ||
		detailDay.Previous == nil || *detailDay.Previous != *resDay.Models[0].Previous {
		t.Fatalf("day detail mismatch: current=%+v current_complete=%+v previous=%+v", detailDay.Current, detailDay.CurrentComplete, detailDay.Previous)
	}

	// 3. 周日场景（today = 2026-01-18，本周 7 天，跨度达最大 371 天）：
	//    首桶周一 2025-01-13 = today - 370 必须落在 371 天快照窗口内，首桶数据完整可见。
	snapSun, err := insights.ReadSnapshot(ctx, db.Reader, reg, utcTime("2026-01-18T12:00:00Z"))
	if err != nil {
		t.Fatal(err)
	}
	resSun, err := snapSun.BuildModels(qWeek)
	if err != nil {
		t.Fatal(err)
	}
	if len(resSun.Starts) != 53 || resSun.Starts[0] != "2025-01-13" || resSun.Starts[52] != "2026-01-12" {
		t.Fatalf("sunday week bounds = len:%d [%s..%s]", len(resSun.Starts), resSun.Starts[0], resSun.Starts[len(resSun.Starts)-1])
	}
	if strVal(resSun.Total.TotalTokens[0]) != "50" {
		t.Fatalf("sunday 371-day window first week bucket tokens = %s, want 50", strVal(resSun.Total.TotalTokens[0]))
	}

	// 4. 周一场景（today = 2026-01-12，closed_before_day = 2026-01-11）：
	//    昨天（周日 2026-01-11）属于倒数第 2 个周桶（索引 51），该桶 partial=false 但 final=false。
	dbMon := openInsightsDB(t, "2024-01-01", "2026-01-11")
	regMon := registerCatalog(t, dbMon, sampleCatalogJSON)
	snapMon, err := insights.ReadSnapshot(ctx, dbMon.Reader, regMon, utcTime("2026-01-12T06:00:00Z"))
	if err != nil {
		t.Fatal(err)
	}
	resMon, err := snapMon.BuildModels(qWeek)
	if err != nil {
		t.Fatal(err)
	}
	if len(resMon.Starts) != 53 || resMon.Starts[51] != "2026-01-05" || resMon.Starts[52] != "2026-01-12" {
		t.Fatalf("monday week bounds = len:%d [51]=%s [52]=%s", len(resMon.Starts), resMon.Starts[51], resMon.Starts[52])
	}
	if resMon.Partial[51] || resMon.Final[51] {
		t.Fatalf("previous week ending yesterday must be partial=false final=false, got partial=%v final=%v", resMon.Partial[51], resMon.Final[51])
	}
	if !resMon.Partial[52] || resMon.Final[52] {
		t.Fatalf("current monday week must be partial=true final=false, got partial=%v final=%v", resMon.Partial[52], resMon.Final[52])
	}

	// 5. 跨闰年 2028-02-29（today = 2028-03-01 周三）：53 个周一桶且首桶为 2027-03-01（周一）。
	snapLeap, err := insights.ReadSnapshot(ctx, db.Reader, reg, utcTime("2028-03-01T00:00:00Z"))
	if err != nil {
		t.Fatal(err)
	}
	resLeap, err := snapLeap.BuildModels(qWeek)
	if err != nil {
		t.Fatal(err)
	}
	if len(resLeap.Starts) != 53 || resLeap.Starts[0] != "2027-03-01" || resLeap.Starts[52] != "2028-02-28" {
		t.Fatalf("leap week bounds = len:%d [%s..%s], want 53 [2027-03-01..2028-02-28]", len(resLeap.Starts), resLeap.Starts[0], resLeap.Starts[len(resLeap.Starts)-1])
	}
	for i, start := range resLeap.Starts {
		d, _ := time.Parse("2006-01-02", start)
		if d.Weekday() != time.Monday {
			t.Fatalf("leap week bucket %d start %q is not Monday", i, start)
		}
	}
}

func TestTopNIncludesTodayAndConservesTotalsAcrossRankings(t *testing.T) {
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
	// 今天 2026-12-02：m-today-only 仅今天有用量，三种排序均应排第一。
	insertSeat(t, db, 1, 1001)
	insertUnsummarizedSeatDay(t, db, "2026-12-02", 1, map[int64]reports.Metrics{
		todayOnlyID: {
			TotalTokens: 99_000_000, InputTokens: 90_000_000, OutputTokens: 9_000_000, CacheReadTokens: 1_000_000,
			RequestCount: 9999, SuccessCount: 9999, TTFTSumMS: 1000, TTFTSamples: 100, LatencySumMS: 2000, LatencySamples: 100,
		},
	})

	snap, err := insights.ReadSnapshot(ctx, db.Reader, reg, utcTime("2026-12-02T12:00:00Z"))
	if err != nil {
		t.Fatal(err)
	}

	// 第一名相同，第二名随 rank_by 变化；top=2 时 series + other 在每个桶上严格守恒。
	for _, tc := range []struct {
		rankBy string
		want2  string
	}{
		{"tokens", "m-tokens"},
		{"requests", "m-requests"},
		{"cost", "m-cost"},
	} {
		q, err := insights.ParseModelsQuery(url.Values{"granularity": {"day"}, "top": {"2"}, "rank_by": {tc.rankBy}})
		if err != nil {
			t.Fatal(err)
		}
		res, err := snap.BuildModels(q)
		if err != nil {
			t.Fatal(err)
		}
		if len(res.Series) != 2 || res.Series[0].Model != "m-today-only" || res.Series[1].Model != tc.want2 {
			t.Fatalf("rank_by=%s: top series = %v, want [m-today-only %s]", tc.rankBy, res.Series, tc.want2)
		}
		if res.Other == nil {
			t.Fatalf("rank_by=%s top=2 must include non-null other", tc.rankBy)
		}
		// 对每个桶校验全部 10 个整数指标满足 sum(series) + other == total。
		for i := range res.Starts {
			assertColumnConservation(t, res, i)
		}
		last := len(res.Starts) - 1
		if strVal(res.Series[0].TotalTokens[last]) != "99000000" || strVal(res.Other.TotalTokens[last]) != "0" {
			t.Fatalf("rank_by=%s today spike should be in the first series", tc.rankBy)
		}
		if len(res.Models) != 4 || res.Models[0].Model != "m-today-only" || res.Models[1].Model != tc.want2 {
			t.Fatalf("rank_by=%s models[] = %+v", tc.rankBy, res.Models)
		}
		m := res.Models[0]
		if m.Current.TotalTokens != "99000000" || m.CurrentComplete == nil || m.CurrentComplete.TotalTokens != "0" ||
			m.Previous == nil || m.Previous.TotalTokens != "0" || strVal(m.Cost) != "1071.00" || strVal(m.CacheSavings) != "9.00" {
			t.Fatalf("today-only summary = %+v", m)
		}
		assertModelsHaveCurrentUsage(t, res.Models)
	}

	detail, err := snap.BuildModelDetail(todayOnlyID, "m-today-only", insights.ModelDetailQuery{Granularity: insights.GranularityDay})
	if err != nil {
		t.Fatal(err)
	}
	if detail.Current.TotalTokens != "99000000" || detail.CurrentComplete == nil || detail.CurrentComplete.TotalTokens != "0" ||
		strVal(detail.Cost) != "1071.00" || strVal(detail.CacheSavings) != "9.00" {
		t.Fatalf("today-only detail = %+v", detail)
	}

	// top=all：other 必须为 null，且 series 包含 m-today-only，使 sum(series) == total 在今天同样成立。
	qAll, err := insights.ParseModelsQuery(url.Values{"granularity": {"day"}, "top": {"all"}})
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

func TestNumericTopIncludesTodayOnlyModelsUnderRankByCost(t *testing.T) {
	ctx := context.Background()
	db := openInsightsDB(t, "2026-11-01", "2026-12-01")
	reg := registerCatalog(t, db, sampleCatalogJSON)
	unpricedID, _ := reg.CanonicalID("model-unpriced") // 缺价模型，完整日有用量
	alphaID, _ := reg.CanonicalID("model-alpha")       // 有价格模型，仅今天有用量

	insertSummarizedDay(t, db, "2026-11-30", map[int64]reports.Metrics{
		unpricedID: {TotalTokens: 500_000, InputTokens: 300_000, OutputTokens: 200_000, RequestCount: 10, SuccessCount: 10},
	})
	insertSeat(t, db, 1, 1001)
	insertUnsummarizedSeatDay(t, db, "2026-12-02", 1, map[int64]reports.Metrics{
		alphaID: {TotalTokens: 1_000_000, InputTokens: 600_000, OutputTokens: 400_000, RequestCount: 20, SuccessCount: 20},
	})

	snap, err := insights.ReadSnapshot(ctx, db.Reader, reg, utcTime("2026-12-02T12:00:00Z"))
	if err != nil {
		t.Fatal(err)
	}

	// 1. week 下仅今天出现的有价模型 model-alpha 排在缺价模型 model-unpriced 前面。
	qTop1, err := insights.ParseModelsQuery(url.Values{"granularity": {"week"}, "rank_by": {"cost"}, "top": {"1"}})
	if err != nil {
		t.Fatal(err)
	}
	resTop1, err := snap.BuildModels(qTop1)
	if err != nil {
		t.Fatal(err)
	}
	if len(resTop1.Series) != 1 || resTop1.Series[0].Model != "model-alpha" {
		t.Fatalf("rank_by=cost&top=1 series = %+v, want [model-alpha]", resTop1.Series)
	}
	if len(resTop1.Models) != 2 || resTop1.Models[0].Model != "model-alpha" || resTop1.Models[0].Current.TotalTokens != "1000000" ||
		resTop1.Models[0].CurrentComplete != nil || resTop1.Models[0].Previous != nil {
		t.Fatalf("week summaries = %+v", resTop1.Models)
	}
	for i := range resTop1.Starts {
		assertColumnConservation(t, resTop1, i)
	}

	// 2. 数字 top 大于本期模型数（top=10）：包含全部本期模型。
	qTop10, err := insights.ParseModelsQuery(url.Values{"granularity": {"day"}, "rank_by": {"cost"}, "top": {"10"}})
	if err != nil {
		t.Fatal(err)
	}
	resTop10, err := snap.BuildModels(qTop10)
	if err != nil {
		t.Fatal(err)
	}
	if len(resTop10.Series) != 2 || resTop10.Series[0].Model != "model-alpha" || resTop10.Series[1].Model != "model-unpriced" {
		t.Fatalf("rank_by=cost&top=10 series = %+v, want [model-alpha model-unpriced]", resTop10.Series)
	}

	// 3. top=all：排序与数字 top 一致，other 为 null。
	qAll, err := insights.ParseModelsQuery(url.Values{"granularity": {"day"}, "rank_by": {"cost"}, "top": {"all"}})
	if err != nil {
		t.Fatal(err)
	}
	resAll, err := snap.BuildModels(qAll)
	if err != nil {
		t.Fatal(err)
	}
	if resAll.Other != nil || len(resAll.Series) != 2 || resAll.Series[0].Model != "model-alpha" || resAll.Series[1].Model != "model-unpriced" {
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

func assertModelsHaveCurrentUsage(t *testing.T, summaries []insights.ModelSummary) {
	t.Helper()
	for _, m := range summaries {
		tokens, err := strconv.ParseInt(m.Current.TotalTokens, 10, 64)
		if err != nil {
			t.Fatalf("model %s invalid current.total_tokens %q: %v", m.Model, m.Current.TotalTokens, err)
		}
		if tokens <= 0 {
			t.Fatalf("model %s in models[] must have positive current total_tokens, got %+v", m.Model, m.Current)
		}
	}
}

func TestDataSinceNullsPreviousCoverageAndPreviousOnlyModels(t *testing.T) {
	ctx := context.Background()
	// today = 2026-12-02, current=[2026-11-02..2026-12-02], previous=[2026-10-03..2026-11-01]。
	// 场景 A：data_since = 2026-11-29（早于 data_since 的日子必须全为 null，且 previous 为 null）。
	dbA := openInsightsDB(t, "2026-11-29", "2026-12-01")
	regA := registerCatalog(t, dbA, sampleCatalogJSON)
	alphaA, _ := regA.CanonicalID("model-alpha")
	insertSummarizedDay(t, dbA, "2026-11-30", map[int64]reports.Metrics{
		alphaA: {TotalTokens: 1000, InputTokens: 600, OutputTokens: 400, RequestCount: 2, SuccessCount: 2},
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

	qDay, _ := insights.ParseModelsQuery(url.Values{"granularity": {"day"}})
	resA, err := snapA.BuildModels(qDay)
	if err != nil {
		t.Fatal(err)
	}
	if len(resA.Models) != 1 || resA.Models[0].CurrentComplete != nil || resA.Models[0].Previous != nil {
		t.Fatalf("current_complete and previous must be null when data_since is after previousStart: %+v", resA.Models)
	}
	assertModelsHaveCurrentUsage(t, resA.Models)
	// 2026-11-28 在 data_since 之前：total、series、other 对应槽位均为 null。
	for i, day := range resA.Starts {
		if day == "2026-11-28" {
			if resA.Total.TotalTokens[i] != nil || resA.Series[0].TotalTokens[i] != nil || resA.Other.TotalTokens[i] != nil {
				t.Fatalf("day before data_since must be null across total/series/other")
			}
		}
	}

	// 场景 B：data_since 仅晚于 previousStart 一天（2026-10-04 vs previousStart=2026-10-03），
	// 上期覆盖不全时：
	// - 所有本期模型的 previous 必须为 null（即使 model-unpriced 在上期已覆盖日期 2026-10-10 有用量）；
	// - 只在上期出现、本期无用量的 model-nocache 不得进入 models[]，也不得进入 series[]。
	dbB := openInsightsDB(t, "2026-10-04", "2026-12-01")
	regB := registerCatalog(t, dbB, sampleCatalogJSON)
	alphaB, _ := regB.CanonicalID("model-alpha")
	proB, _ := regB.CanonicalID("model-nocache")
	unpricedB, _ := regB.CanonicalID("model-unpriced")
	insertSummarizedDay(t, dbB, "2026-10-10", map[int64]reports.Metrics{
		proB:      {TotalTokens: 500, InputTokens: 300, OutputTokens: 200, RequestCount: 1, SuccessCount: 1},
		unpricedB: {TotalTokens: 250, InputTokens: 150, OutputTokens: 100, RequestCount: 1, SuccessCount: 1},
	})
	insertSummarizedDay(t, dbB, "2026-11-20", map[int64]reports.Metrics{
		alphaB:    {TotalTokens: 1000, InputTokens: 600, OutputTokens: 400, RequestCount: 2, SuccessCount: 2},
		unpricedB: {TotalTokens: 400, InputTokens: 240, OutputTokens: 160, RequestCount: 2, SuccessCount: 2},
	})
	snapB, err := insights.ReadSnapshot(ctx, dbB.Reader, regB, utcTime("2026-12-02T12:00:00Z"))
	if err != nil {
		t.Fatal(err)
	}
	resB, err := snapB.BuildModels(qDay)
	if err != nil {
		t.Fatal(err)
	}
	if len(resB.Models) != 2 {
		t.Fatalf("partial previous coverage models[] len = %d, want 2: %+v", len(resB.Models), resB.Models)
	}
	if resB.Models[0].Model != "model-alpha" || resB.Models[0].Current.TotalTokens != "1000" || resB.Models[0].Previous != nil {
		t.Fatalf("partial previous coverage model-alpha = %+v", resB.Models[0])
	}
	if resB.Models[1].Model != "model-unpriced" || resB.Models[1].Current.TotalTokens != "400" || resB.Models[1].Previous != nil {
		t.Fatalf("partial previous coverage model-unpriced = %+v", resB.Models[1])
	}
	for _, m := range resB.Models {
		if m.Model == "model-nocache" {
			t.Fatalf("previous-only model-nocache must not appear in models[]: %+v", resB.Models)
		}
	}
	assertModelsHaveCurrentUsage(t, resB.Models)
	if len(resB.Series) != 2 || resB.Series[0].Model != "model-alpha" || resB.Series[1].Model != "model-unpriced" {
		t.Fatalf("previous-only model must not enter series: %+v", resB.Series)
	}

	// 场景 C：data_since == previousStart（2026-10-03）刚好完整覆盖上期：
	// - models[] 仍只返回本期有用量的模型（model-alpha、model-unpriced），不包含仅在上期活跃的 model-nocache；
	// - 本期模型的 previous 均为非空：上期无用量的 model-alpha 为 "0"，上期有用量的 model-unpriced 为 "250"；
	// - 单模型接口 /v1/insights/models/model-nocache 仍正常返回 current="0"、previous="500"。
	if _, err := dbB.Writer.Exec(`UPDATE insights_state SET since_day = '2026-10-03' WHERE id = 1`); err != nil {
		t.Fatal(err)
	}
	snapC, err := insights.ReadSnapshot(ctx, dbB.Reader, regB, utcTime("2026-12-02T12:00:00Z"))
	if err != nil {
		t.Fatal(err)
	}
	resC, err := snapC.BuildModels(qDay)
	if err != nil {
		t.Fatal(err)
	}
	if len(resC.Models) != 2 {
		t.Fatalf("full previous coverage models[] len = %d, want 2: %+v", len(resC.Models), resC.Models)
	}
	if resC.Models[0].Model != "model-alpha" || resC.Models[0].Current.TotalTokens != "1000" || resC.Models[0].Previous == nil || resC.Models[0].Previous.TotalTokens != "0" {
		t.Fatalf("model-alpha current-only summary = %+v", resC.Models[0])
	}
	if resC.Models[1].Model != "model-unpriced" || resC.Models[1].Current.TotalTokens != "400" ||
		resC.Models[1].Previous == nil || resC.Models[1].Previous.TotalTokens != "250" ||
		resC.Models[1].Previous.InputTokens != "150" || resC.Models[1].Previous.OutputTokens != "100" ||
		resC.Models[1].Previous.RequestCount != "1" || resC.Models[1].Previous.SuccessCount != "1" {
		t.Fatalf("model-unpriced both-period summary = %+v", resC.Models[1])
	}
	for _, m := range resC.Models {
		if m.Model == "model-nocache" {
			t.Fatalf("previous-only model-nocache must not appear in models[]: %+v", resC.Models)
		}
	}
	assertModelsHaveCurrentUsage(t, resC.Models)

	dqDay, err := insights.ParseModelDetailQuery(url.Values{"granularity": {"day"}})
	if err != nil {
		t.Fatal(err)
	}
	detailC, err := snapC.BuildModelDetail(proB, "model-nocache", dqDay)
	if err != nil {
		t.Fatal(err)
	}
	if detailC.Current.TotalTokens != "0" || detailC.Previous == nil ||
		detailC.Previous.TotalTokens != "500" || detailC.Previous.InputTokens != "300" ||
		detailC.Previous.OutputTokens != "200" || detailC.Previous.RequestCount != "1" ||
		detailC.Previous.SuccessCount != "1" || strVal(detailC.FirstSeen) != "2026-10-10" {
		t.Fatalf("model-nocache detail day previous = current:%+v previous:%+v first_seen:%s",
			detailC.Current, detailC.Previous, strVal(detailC.FirstSeen))
	}

	// 场景 D：model-nocache 在上期（2026-10-10）与今天（2026-12-02）有用量，但本期完整日无用量：
	// model-nocache 应进入 series[] 和 models[]，环比按完整日 0 对比上期 500。
	insertSeat(t, dbB, 1, 1001)
	insertUnsummarizedSeatDay(t, dbB, "2026-12-02", 1, map[int64]reports.Metrics{
		proB: {TotalTokens: 300, InputTokens: 200, OutputTokens: 100, RequestCount: 1, SuccessCount: 1},
	})
	snapD, err := insights.ReadSnapshot(ctx, dbB.Reader, regB, utcTime("2026-12-02T12:00:00Z"))
	if err != nil {
		t.Fatal(err)
	}
	qDayAll, _ := insights.ParseModelsQuery(url.Values{"granularity": {"day"}, "top": {"all"}})
	resD, err := snapD.BuildModels(qDayAll)
	if err != nil {
		t.Fatal(err)
	}
	if len(resD.Series) != 3 || resD.Series[2].Model != "model-nocache" || resD.Other != nil {
		t.Fatalf("top=all series with previous+today model = %+v other=%v", resD.Series, resD.Other)
	}
	for i := range resD.Starts {
		assertColumnConservation(t, resD, i)
	}
	if len(resD.Models) != 3 || resD.Models[0].Model != "model-alpha" || resD.Models[1].Model != "model-unpriced" || resD.Models[2].Model != "model-nocache" {
		t.Fatalf("models[] with previous+today model: %+v", resD.Models)
	}
	m := resD.Models[2]
	if m.Current.TotalTokens != "300" || m.CurrentComplete == nil || m.CurrentComplete.TotalTokens != "0" || m.Previous == nil || m.Previous.TotalTokens != "500" {
		t.Fatalf("previous+today summary = %+v", m)
	}
	assertModelsHaveCurrentUsage(t, resD.Models)
	// 核对 models[].current 之和等于全站所有桶合计（含今天）。
	var sumCurrentTokens, siteTokens int64
	for _, m := range resD.Models {
		v, _ := strconv.ParseInt(m.Current.TotalTokens, 10, 64)
		sumCurrentTokens += v
	}
	for _, tokens := range resD.Total.TotalTokens {
		v, _ := strconv.ParseInt(*tokens, 10, 64)
		siteTokens += v
	}
	if sumCurrentTokens != siteTokens || sumCurrentTokens != 1700 {
		t.Fatalf("sum(models[].current.total_tokens)=%d vs site total=%d, want 1700", sumCurrentTokens, siteTokens)
	}
}

// aliasPricingCatalogJSON 是自包含的测试目录：规范名降级为别名、cache_read 缺价两种情形均在此显式构造，
// 不依赖仓库里随时会调价或补价的 config/models.json。
const aliasPricingCatalogJSON = `{"currency":"USD","price_unit":"per_million_tokens","models":[
	{"model_name":"model-renamed-v2","alias":["model-renamed-v1"],"prices":{"default":{"input":"0.3","output":"1.2","cache_read":"0.006","cache_write":null}}},
	{"model_name":"model-nocache","alias":[],"prices":{"default":{"input":"30","output":"180","cache_read":null,"cache_write":null}}}
]}`

func TestModelResolutionHistoricalCanonicalAndMissingPrices(t *testing.T) {
	ctx := context.Background()

	// 1. 新库（models 表中只有当前规范名 model-renamed-v2，没有历史规范名 model-renamed-v1）：
	//    查询 model-renamed-v1（不区分大小写）应通过目录别名解析到 model-renamed-v2。
	dbFresh := openInsightsDB(t, "2026-11-29", "2026-12-01")
	regFresh := registerCatalog(t, dbFresh, aliasPricingCatalogJSON)
	renamedV2ID, _ := regFresh.CanonicalID("model-renamed-v2")
	proID, _ := regFresh.CanonicalID("model-nocache")

	insertSummarizedDay(t, dbFresh, "2026-11-30", map[int64]reports.Metrics{
		renamedV2ID: {
			TotalTokens: 1_500_000, InputTokens: 1_000_000, OutputTokens: 500_000,
			CacheReadTokens: 1_000_000, RequestCount: 10, SuccessCount: 10,
		},
		proID: {
			TotalTokens: 1_100_000, InputTokens: 1_000_000, OutputTokens: 100_000,
			CacheReadTokens: 600_000, RequestCount: 5, SuccessCount: 5,
		},
	})

	snapFresh, err := insights.ReadSnapshot(ctx, dbFresh.Reader, regFresh, utcTime("2026-12-02T12:00:00Z"))
	if err != nil {
		t.Fatal(err)
	}
	id, name, found := snapFresh.ResolveModel("Model-Renamed-V1")
	if !found || id != renamedV2ID || name != "model-renamed-v2" {
		t.Fatalf("fresh DB alias resolve model-renamed-v1 = (%d, %q, %v), want (%d, model-renamed-v2, true)", id, name, found, renamedV2ID)
	}
	if _, _, found := snapFresh.ResolveModel("nonexistent-model-xyz"); found {
		t.Fatal("unknown model should not resolve")
	}

	// 花费与缓存节省口径（单价来自上方测试目录）：
	// - model-nocache: input=30, output=180, cache_read=null -> cost=48.00，cache_savings 必须为 null！
	// - model-renamed-v2: input=0.3, output=1.2, cache_read=0.006 -> cost = 1M*0.006 + 0.5M*1.2 = $0.606 -> "0.61",
	//   cache_savings = 1M * (0.3 - 0.006) / 1M = $0.294 -> "0.29"
	qDay, _ := insights.ParseModelsQuery(url.Values{"granularity": {"day"}})
	resFresh, err := snapFresh.BuildModels(qDay)
	if err != nil {
		t.Fatal(err)
	}
	byModel := make(map[string]insights.ModelSummary, len(resFresh.Models))
	for _, m := range resFresh.Models {
		byModel[m.Model] = m
	}
	if strVal(byModel["model-nocache"].Cost) != "48.00" || byModel["model-nocache"].CacheSavings != nil {
		t.Fatalf("model-nocache cost=%s cache_savings=%s, want cost=48.00 cache_savings=null",
			strVal(byModel["model-nocache"].Cost), strVal(byModel["model-nocache"].CacheSavings))
	}
	if strVal(byModel["model-renamed-v2"].Cost) != "0.61" || strVal(byModel["model-renamed-v2"].CacheSavings) != "0.29" {
		t.Fatalf("model-renamed-v2 cost=%s cache_savings=%s, want 0.61 / 0.29",
			strVal(byModel["model-renamed-v2"].Cost), strVal(byModel["model-renamed-v2"].CacheSavings))
	}
	// 检查 2026-11-30 当天 total.cost = 48.00 + 0.606 = 48.606 -> "48.61"。
	for i, day := range resFresh.Starts {
		if day == "2026-11-30" && strVal(resFresh.Total.Cost[i]) != "48.61" {
			t.Fatalf("2026-11-30 total.cost = %s, want 48.61", strVal(resFresh.Total.Cost[i]))
		}
	}

	// 2. 历史库：models 表中同时存在历史规范名 model-renamed-v1 与新规范名 model-renamed-v2。
	//    按 §3.5，必须先匹配 models 表的规范名，返回历史行（且因已从目录降级为别名，历史 ID 无定价，cost/cache_savings 为 null）。
	var renamedV1ID int64
	if err := dbFresh.Writer.QueryRow(`INSERT INTO models(model_name) VALUES('model-renamed-v1') RETURNING id`).Scan(&renamedV1ID); err != nil {
		t.Fatal(err)
	}
	insertSummarizedDay(t, dbFresh, "2026-11-29", map[int64]reports.Metrics{
		renamedV1ID: {TotalTokens: 7777, InputTokens: 5000, OutputTokens: 2777, RequestCount: 3, SuccessCount: 3},
	})
	snapHist, err := insights.ReadSnapshot(ctx, dbFresh.Reader, regFresh, utcTime("2026-12-02T12:00:00Z"))
	if err != nil {
		t.Fatal(err)
	}
	hid, hname, hfound := snapHist.ResolveModel("Model-Renamed-V1")
	if !hfound || hid != renamedV1ID || hname != "model-renamed-v1" {
		t.Fatalf("historical canonical model-renamed-v1 must match models table first: got (%d, %q, %v), want (%d, model-renamed-v1, true)",
			hid, hname, hfound, renamedV1ID)
	}
	dq, _ := insights.ParseModelDetailQuery(url.Values{"granularity": {"day"}})
	detail, err := snapHist.BuildModelDetail(hid, hname, dq)
	if err != nil {
		t.Fatal(err)
	}
	if detail.Model != "model-renamed-v1" || detail.Current.TotalTokens != "7777" || detail.Cost != nil || detail.CacheSavings != nil {
		t.Fatalf("historical model detail = %+v", detail)
	}
}

func TestWeekTopAllManyModelsHasNoCellLimit(t *testing.T) {
	ctx := context.Background()
	db := openInsightsDB(t, "2025-01-01", "2026-12-01")

	// 构造 150 个活跃模型：按新契约去掉单次格数上限，granularity=week&top=all 必须直接成功返回 53 个周一桶与全部 150 条序列。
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

	qAllWeek, _ := insights.ParseModelsQuery(url.Values{"granularity": {"week"}, "top": {"all"}})
	resAllWeek, err := snap.BuildModels(qAllWeek)
	if err != nil {
		t.Fatalf("week+top=all with 150 models must succeed: %v", err)
	}
	if len(resAllWeek.Starts) != 53 || len(resAllWeek.Series) != 150 || resAllWeek.Other != nil || len(resAllWeek.Models) != 150 {
		t.Fatalf("unexpected week+top=all output: starts=%d series=%d other=%v models=%d",
			len(resAllWeek.Starts), len(resAllWeek.Series), resAllWeek.Other, len(resAllWeek.Models))
	}
	for i, start := range resAllWeek.Starts {
		d, _ := time.Parse("2006-01-02", start)
		if d.Weekday() != time.Monday {
			t.Fatalf("week bucket %d start %q is not Monday", i, start)
		}
	}
}

func TestParseQueryValidation(t *testing.T) {
	// 默认值检查（未知参数及已移除的 range 参数均被忽略，默认 granularity=day）。
	q, err := insights.ParseModelsQuery(url.Values{"ignored": {"anything"}, "range": {"1y"}})
	if err != nil {
		t.Fatal(err)
	}
	if q.Granularity != "day" || q.Top.All || q.Top.N != 10 || q.RankBy != "tokens" {
		t.Fatalf("unexpected default query: %+v", q)
	}
	dq, err := insights.ParseModelDetailQuery(url.Values{"range": {"30d"}, "ignored": {"x"}})
	if err != nil || dq.Granularity != "day" {
		t.Fatalf("unexpected default detail query: %+v err=%v", dq, err)
	}
	// 边界合法值。
	for _, valid := range []url.Values{
		{"granularity": {"day"}, "top": {"1"}, "rank_by": {"tokens"}},
		{"granularity": {"week"}, "top": {"50"}, "rank_by": {"requests"}},
		{"granularity": {"week"}, "top": {"all"}, "rank_by": {"cost"}},
	} {
		if _, err := insights.ParseModelsQuery(valid); err != nil {
			t.Fatalf("valid query %v rejected: %v", valid, err)
		}
	}
	// 非法或重复参数组合。
	invalidCases := []url.Values{
		{"granularity": {"month"}},
		{"granularity": {"hour"}},
		{"granularity": {"year"}},
		{"granularity": {""}},
		{"granularity": {"day", "week"}},
		{"granularity": {"day", "day"}},
		{"top": {"0"}},
		{"top": {"-1"}},
		{"top": {"51"}},
		{"top": {"010"}},
		{"top": {"+10"}},
		{"top": {"ALL"}},
		{"top": {""}},
		{"top": {"10", "10"}},
		{"rank_by": {"latency"}},
		{"rank_by": {""}},
		{"rank_by": {"tokens", "cost"}},
	}
	for _, bad := range invalidCases {
		if _, err := insights.ParseModelsQuery(bad); !errors.Is(err, insights.ErrInvalidParameter) {
			t.Fatalf("invalid query %v: err = %v, want ErrInvalidParameter", bad, err)
		}
	}
	for _, bad := range []url.Values{
		{"granularity": {"month"}},
		{"granularity": {"quarter"}},
		{"granularity": {""}},
		{"granularity": {"day", "week"}},
	} {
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
	qDay, _ := insights.ParseModelsQuery(url.Values{"granularity": {"day"}})
	resEUR, err := snapEUR.BuildModels(qDay)
	if err != nil {
		t.Fatal(err)
	}
	if len(resEUR.Models) != 1 || resEUR.Models[0].Cost != nil || resEUR.Models[0].CacheSavings != nil {
		t.Fatalf("EUR catalog model cost/savings must be null: %+v", resEUR.Models)
	}

	// 2. USD 目录但当天仅有缺价模型 model-unpriced 产生用量：全站当天 cost 为 null（不能伪报 "0.00"）。
	dbUnpriced := openInsightsDB(t, "2026-11-29", "2026-12-01")
	regUnpriced := registerCatalog(t, dbUnpriced, sampleCatalogJSON)
	unpricedID, _ := regUnpriced.CanonicalID("model-unpriced")
	insertSummarizedDay(t, dbUnpriced, "2026-11-30", map[int64]reports.Metrics{
		unpricedID: {TotalTokens: 500_000, InputTokens: 300_000, OutputTokens: 200_000, RequestCount: 5, SuccessCount: 5},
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
	alphaID, _ := reg.CanonicalID("model-alpha")
	proID, _ := reg.CanonicalID("model-nocache")

	// model-alpha 单日 800 input tokens * $5/1M = $0.004 -> 单日格式化 "0.00"，两天未舍入累加为 $0.008 -> 周桶与本期合计 "0.01"。
	insertSummarizedDay(t, db, "2026-12-03", map[int64]reports.Metrics{
		alphaID: {TotalTokens: 800, InputTokens: 800, RequestCount: 1, SuccessCount: 1},
	})
	insertSummarizedDay(t, db, "2026-12-04", map[int64]reports.Metrics{
		alphaID: {TotalTokens: 800, InputTokens: 800, RequestCount: 1, SuccessCount: 1},
	})

	snap, err := insights.ReadSnapshot(ctx, db.Reader, reg, utcTime("2026-12-06T12:00:00Z"))
	if err != nil {
		t.Fatal(err)
	}

	// 按周分桶：53 个周一桶，早于 data_since 的整周为 null；跨越 data_since 的本周桶应汇总 12-03+12-04 = 1600 tokens，未舍入花费 $0.008 -> "0.01"。
	qWeek, _ := insights.ParseModelsQuery(url.Values{"granularity": {"week"}})
	resWeek, err := snap.BuildModels(qWeek)
	if err != nil {
		t.Fatal(err)
	}
	if len(resWeek.Starts) != 53 {
		t.Fatalf("week starts len = %d, want 53", len(resWeek.Starts))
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

	// 单模型详情：model-nocache 存在于目录但零用量 -> first_seen=null, current 全零, cost="0.00", cache_savings=null。
	dq, _ := insights.ParseModelDetailQuery(url.Values{"granularity": {"day"}})
	detail, err := snap.BuildModelDetail(proID, "model-nocache", dq)
	if err != nil {
		t.Fatal(err)
	}
	if detail.FirstSeen != nil || detail.Current.TotalTokens != "0" || detail.Previous != nil || strVal(detail.Cost) != "0.00" || detail.CacheSavings != nil {
		t.Fatalf("zero-usage model detail = %+v", detail)
	}

	// ETag 规范化等价检查（默认参数与显式写出默认值应产生同一弱 ETag，且不同 granularity 产生不同 ETag）与目录调价变化检查。
	qDefault, _ := insights.ParseModelsQuery(nil)
	qExplicit, _ := insights.ParseModelsQuery(url.Values{"granularity": {"day"}, "top": {"10"}, "rank_by": {"tokens"}})
	etag1 := snap.ModelsETag(qDefault)
	etag2 := snap.ModelsETag(qExplicit)
	if !strings.HasPrefix(etag1, `W/"`) || !strings.HasSuffix(etag1, `"`) || etag1 != etag2 {
		t.Fatalf("weak ETag normalization mismatch: %q vs %q", etag1, etag2)
	}
	if snap.ModelsETag(qWeek) == etag1 {
		t.Fatalf("week and day ETag must differ: %q", etag1)
	}
	// 响应新增 current_complete 后，升级前按旧格式签发的 ETag 不得再命中 304。
	legacyETag := func(params string) string {
		sum := sha256.Sum256([]byte(params))
		return fmt.Sprintf(`W/"%s-%s"`, snap.Tag, hex.EncodeToString(sum[:8]))
	}
	if etag1 == legacyETag("models:day:10:tokens") {
		t.Fatalf("models ETag must not match pre-current_complete format: %q", etag1)
	}
	if etag := snap.ModelDetailETag(proID, dq); etag == legacyETag(fmt.Sprintf("model:%d:day", proID)) {
		t.Fatalf("model detail ETag must not match pre-current_complete format: %q", etag)
	}
	regUpdated := registerCatalog(t, db, `{
		"currency": "USD",
		"price_unit": "per_million_tokens",
		"models": [
			{"model_name": "model-alpha", "alias": ["model-alpha-latest"], "prices": {"default": {"input": "6", "output": "25", "cache_read": "0.5", "cache_write": "6.25"}}},
			{"model_name": "model-nocache", "alias": ["model-nocache-dated"], "prices": {"default": {"input": "30", "output": "180", "cache_read": null, "cache_write": null}}},
			{"model_name": "model-unpriced", "alias": [], "prices": {"default": {"input": null, "output": null, "cache_read": null, "cache_write": null}}}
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

func TestZeroTokenModelsExcludedAndStrictlyConservedAcrossEndpoints(t *testing.T) {
	ctx := context.Background()
	// today = 2026-12-02, closed_before_day = 2026-12-01, current=[2026-11-02..2026-12-02], previous=[2026-10-03..2026-11-01]。
	db := openInsightsDB(t, "2026-10-01", "2026-12-01")
	reg := registerCatalog(t, db, `{
		"currency": "USD",
		"price_unit": "per_million_tokens",
		"models": [
			{"model_name": "model-alpha",            "alias": [], "prices": {"default": {"input": "5",  "output": "25", "cache_read": "0.5", "cache_write": "6.25"}}},
			{"model_name": "model-beta",             "alias": [], "prices": {"default": {"input": "20", "output": "80", "cache_read": "2",   "cache_write": null}}},
			{"model_name": "model-unpriced",         "alias": [], "prices": {"default": {"input": null, "output": null, "cache_read": null,  "cache_write": null}}},
			{"model_name": "model-failed-only",      "alias": [], "prices": {"default": {"input": "1",  "output": "2",  "cache_read": "0.1", "cache_write": null}}},
			{"model_name": "model-zero-success",     "alias": [], "prices": {"default": {"input": "2",  "output": "4",  "cache_read": "0.2", "cache_write": null}}},
			{"model_name": "model-prev-pos-cur-zero","alias": [], "prices": {"default": {"input": "3",  "output": "6",  "cache_read": "0.3", "cache_write": null}}}
		]
	}`)
	alphaID, _ := reg.CanonicalID("model-alpha")
	betaID, _ := reg.CanonicalID("model-beta")
	unpricedID, _ := reg.CanonicalID("model-unpriced")
	failedID, _ := reg.CanonicalID("model-failed-only")
	zeroSuccessID, _ := reg.CanonicalID("model-zero-success")
	prevOnlyID, _ := reg.CanonicalID("model-prev-pos-cur-zero")
	insertSeat(t, db, 1, 1001)

	// 上期（2026-10-05 零 token 日、2026-10-10 正向日）：model-alpha 跳过 10-05，first_seen 应为 2026-10-10。
	insertSummarizedDay(t, db, "2026-10-05", map[int64]reports.Metrics{
		alphaID:  {TotalTokens: 0, RequestCount: 12, SuccessCount: 0},
		failedID: {TotalTokens: 0, RequestCount: 50, SuccessCount: 0},
	})
	insertSummarizedDay(t, db, "2026-10-10", map[int64]reports.Metrics{
		alphaID:    {TotalTokens: 400_000, InputTokens: 250_000, OutputTokens: 150_000, RequestCount: 8, SuccessCount: 6},
		prevOnlyID: {TotalTokens: 300_000, InputTokens: 200_000, OutputTokens: 100_000, RequestCount: 5, SuccessCount: 5},
	})

	// 本期仅有零 token 行的已汇总封窗日（2026-11-27）：含缺价与有价零 token 模型，overview 仍应输出 "0"/"0.00" 且 final=true。
	insertSummarizedDay(t, db, "2026-11-27", map[int64]reports.Metrics{
		failedID:      {TotalTokens: 0, RequestCount: 500, SuccessCount: 0},
		zeroSuccessID: {TotalTokens: 0, RequestCount: 300, SuccessCount: 300, TTFTSumMS: 3000, TTFTSamples: 300},
		unpricedID:    {TotalTokens: 0, RequestCount: 100, SuccessCount: 100},
	})

	// 本期仅缺价正向模型 + 有价零 token 模型日（2026-11-28）：有价零 token 模型被过滤，当天全站 cost 必须为 null。
	insertSummarizedDay(t, db, "2026-11-28", map[int64]reports.Metrics{
		unpricedID: {TotalTokens: 500_000, InputTokens: 300_000, OutputTokens: 200_000, RequestCount: 10, SuccessCount: 9},
		failedID:   {TotalTokens: 0, RequestCount: 2000, SuccessCount: 0},
	})

	// 本期活跃模型零 token 日（2026-11-29）：model-alpha 与 model-prev-pos-cur-zero 当日零 token。
	insertSummarizedDay(t, db, "2026-11-29", map[int64]reports.Metrics{
		alphaID:    {TotalTokens: 0, RequestCount: 9, SuccessCount: 0},
		prevOnlyID: {TotalTokens: 0, RequestCount: 99, SuccessCount: 99},
	})

	// 本期主活跃已汇总日（2026-11-30）：正向模型 + 高请求量零 token 模型混存。
	insertSummarizedDay(t, db, "2026-11-30", map[int64]reports.Metrics{
		alphaID: {
			TotalTokens: 2_000_000, InputTokens: 1_500_000, OutputTokens: 500_000,
			CacheReadTokens: 200_000, RequestCount: 40, SuccessCount: 35,
			TTFTSumMS: 420.5, TTFTSamples: 35, LatencySumMS: 2100.25, LatencySamples: 35,
		},
		betaID: {
			TotalTokens: 1_000_000, InputTokens: 400_000, OutputTokens: 600_000,
			RequestCount: 10, SuccessCount: 10,
			TTFTSumMS: 100.0, TTFTSamples: 10, LatencySumMS: 800.0, LatencySamples: 10,
		},
		failedID:      {TotalTokens: 0, RequestCount: 5000, SuccessCount: 0},
		zeroSuccessID: {TotalTokens: 0, RequestCount: 4000, SuccessCount: 4000, TTFTSumMS: 8000, TTFTSamples: 4000, LatencySumMS: 16000, LatencySamples: 4000},
	})

	// 今天（2026-12-02，未汇总）：model-alpha 正向用量 + 两个零 token 模型。
	insertUnsummarizedSeatDay(t, db, "2026-12-02", 1, map[int64]reports.Metrics{
		alphaID:       {TotalTokens: 500_000, InputTokens: 300_000, OutputTokens: 200_000, RequestCount: 7, SuccessCount: 5, TTFTSumMS: 50, TTFTSamples: 5, LatencySumMS: 250, LatencySamples: 5},
		failedID:      {TotalTokens: 0, RequestCount: 900, SuccessCount: 0},
		zeroSuccessID: {TotalTokens: 0, RequestCount: 800, SuccessCount: 800},
	})

	snap, err := insights.ReadSnapshot(ctx, db.Reader, reg, utcTime("2026-12-02T12:00:00Z"))
	if err != nil {
		t.Fatal(err)
	}

	ov, err := snap.BuildOverview()
	if err != nil {
		t.Fatal(err)
	}
	ovIdxByDay := make(map[string]int, len(ov.Starts))
	for i, d := range ov.Starts {
		ovIdxByDay[d] = i
	}
	// 2026-11-27（零 token 汇总封窗日）：final=true、显式 "0"/"0.00"；2026-11-28（缺价正向 + 有价零 token）：model_count=1、cost=null。
	if i := ovIdxByDay["2026-11-27"]; !ov.Final[i] || strVal(ov.Days.TotalTokens[i]) != "0" || strVal(ov.Days.RequestCount[i]) != "0" || strVal(ov.Days.ModelCount[i]) != "0" || strVal(ov.Days.Cost[i]) != "0.00" {
		t.Fatalf("overview 2026-11-27 mismatch: final=%v tokens=%s req=%s models=%s cost=%s",
			ov.Final[i], strVal(ov.Days.TotalTokens[i]), strVal(ov.Days.RequestCount[i]), strVal(ov.Days.ModelCount[i]), strVal(ov.Days.Cost[i]))
	}
	if i := ovIdxByDay["2026-11-28"]; strVal(ov.Days.ModelCount[i]) != "1" || ov.Days.Cost[i] != nil {
		t.Fatalf("overview 2026-11-28 unpriced-only active day mismatch: models=%s cost=%s", strVal(ov.Days.ModelCount[i]), strVal(ov.Days.Cost[i]))
	}
	if i := ovIdxByDay["2026-11-29"]; strVal(ov.Days.TotalTokens[i]) != "0" || strVal(ov.Days.RequestCount[i]) != "0" || strVal(ov.Days.ModelCount[i]) != "0" {
		t.Fatalf("overview 2026-11-29 zero-token active-model day mismatch: tokens=%s req=%s models=%s",
			strVal(ov.Days.TotalTokens[i]), strVal(ov.Days.RequestCount[i]), strVal(ov.Days.ModelCount[i]))
	}

	alwaysExcluded := map[string]bool{
		"model-failed-only":  true,
		"model-zero-success": true,
	}

	for _, gran := range []string{"day", "week"} {
		for _, top := range []string{"1", "2", "all"} {
			for _, rankBy := range []string{"tokens", "requests", "cost"} {
				q, err := insights.ParseModelsQuery(url.Values{"granularity": {gran}, "top": {top}, "rank_by": {rankBy}})
				if err != nil {
					t.Fatal(err)
				}
				res, err := snap.BuildModels(q)
				if err != nil {
					t.Fatal(err)
				}
				// 零 token 模型不得进入 series 或 models[]（即便 rank_by=requests 且请求数极高）；
				// model-prev-pos-cur-zero 在 day 粒度下本期仅有零 token 行，必须排除；在 week 粒度下含 10-10 正向日，保留且不含 11-29 的 99 次零 token 请求。
				for _, s := range res.Series {
					if alwaysExcluded[s.Model] || (gran == "day" && s.Model == "model-prev-pos-cur-zero") {
						t.Fatalf("gran=%s top=%s rank_by=%s: zero-token model %s leaked into series", gran, top, rankBy, s.Model)
					}
				}
				sawPrevOnlyInWeek := false
				for _, m := range res.Models {
					if alwaysExcluded[m.Model] || (gran == "day" && m.Model == "model-prev-pos-cur-zero") {
						t.Fatalf("gran=%s top=%s rank_by=%s: zero-token model %s leaked into models[]", gran, top, rankBy, m.Model)
					}
					if gran == "week" && m.Model == "model-prev-pos-cur-zero" {
						sawPrevOnlyInWeek = true
						if m.Current.TotalTokens != "300000" || m.Current.RequestCount != "5" || m.Current.SuccessCount != "5" {
							t.Fatalf("gran=week model-prev-pos-cur-zero leaked zero-token day metrics: %+v", m.Current)
						}
					}
				}
				if gran == "week" && !sawPrevOnlyInWeek {
					t.Fatalf("gran=week top=%s rank_by=%s: expected model-prev-pos-cur-zero from 2026-10-10 positive day", top, rankBy)
				}
				assertModelsHaveCurrentUsage(t, res.Models)

				// 每个桶上 sum(series)+other == total 严格守恒。
				for i := range res.Starts {
					assertColumnConservation(t, res, i)
				}

				// sum(models[].current) == sum(total) 严格守恒（tokens/requests/success/samples）。
				sumCol := func(col []*string) int64 {
					var total int64
					for _, p := range col {
						if p == nil {
							continue
						}
						v, err := strconv.ParseInt(*p, 10, 64)
						if err != nil {
							t.Fatalf("invalid int %q: %v", *p, err)
						}
						total += v
					}
					return total
				}
				var sumTokens, sumReqs, sumSuc, sumTS, sumLS int64
				for _, m := range res.Models {
					v, _ := strconv.ParseInt(m.Current.TotalTokens, 10, 64)
					sumTokens += v
					v, _ = strconv.ParseInt(m.Current.RequestCount, 10, 64)
					sumReqs += v
					v, _ = strconv.ParseInt(m.Current.SuccessCount, 10, 64)
					sumSuc += v
					v, _ = strconv.ParseInt(m.Current.TTFTSamples, 10, 64)
					sumTS += v
					v, _ = strconv.ParseInt(m.Current.LatencySamples, 10, 64)
					sumLS += v
				}
				if sumTokens != sumCol(res.Total.TotalTokens) ||
					sumReqs != sumCol(res.Total.RequestCount) ||
					sumSuc != sumCol(res.Total.SuccessCount) ||
					sumTS != sumCol(res.Total.TTFTSamples) ||
					sumLS != sumCol(res.Total.LatencySamples) {
					t.Fatalf("gran=%s top=%s rank_by=%s: sum(models[].current) != sum(total)", gran, top, rankBy)
				}

				// day 粒度逐日核对 models.total 与 overview.days 完全一致。
				if gran == "day" {
					for i, day := range res.Starts {
						oi := ovIdxByDay[day]
						if strVal(res.Total.TotalTokens[i]) != strVal(ov.Days.TotalTokens[oi]) ||
							strVal(res.Total.RequestCount[i]) != strVal(ov.Days.RequestCount[oi]) ||
							strVal(res.Total.SuccessCount[i]) != strVal(ov.Days.SuccessCount[oi]) ||
							strVal(res.Total.TTFTSumMS[i]) != strVal(ov.Days.TTFTSumMS[oi]) ||
							strVal(res.Total.LatencySumMS[i]) != strVal(ov.Days.LatencySumMS[oi]) ||
							strVal(res.Total.Cost[i]) != strVal(ov.Days.Cost[oi]) ||
							res.Final[i] != ov.Final[oi] || res.Partial[i] != ov.Partial[oi] {
							t.Fatalf("day %s overview vs models.total mismatch (top=%s rank_by=%s)", day, top, rankBy)
						}
					}
				}
			}
		}
	}

	// 验证仅有零 token 行的已知模型在 BuildModelDetail 返回全零指标与 first_seen=null。
	for _, tc := range []struct {
		id   int64
		name string
	}{
		{failedID, "model-failed-only"},
		{zeroSuccessID, "model-zero-success"},
	} {
		for _, gran := range []string{"day", "week"} {
			detail, err := snap.BuildModelDetail(tc.id, tc.name, insights.ModelDetailQuery{Granularity: gran})
			if err != nil {
				t.Fatal(err)
			}
			if detail.FirstSeen != nil || detail.Current.TotalTokens != "0" || detail.Current.RequestCount != "0" ||
				detail.Current.SuccessCount != "0" || detail.Current.TTFTSumMS != "0.000" || strVal(detail.Cost) != "0.00" {
				t.Fatalf("%s (%s) detail = %+v, want zero metrics and first_seen=null", tc.name, gran, detail)
			}
			for i := range detail.Starts {
				if detail.Buckets.TotalTokens[i] != nil && (*detail.Buckets.TotalTokens[i] != "0" || *detail.Buckets.RequestCount[i] != "0") {
					t.Fatalf("%s (%s) bucket %d non-zero: tokens=%s req=%s", tc.name, gran, i, strVal(detail.Buckets.TotalTokens[i]), strVal(detail.Buckets.RequestCount[i]))
				}
			}
		}
	}

	// 上期正向、本期仅零 token 的模型：详情返回 current="0"、previous="300000"、first_seen="2026-10-10"。
	prevOnlyDetail, err := snap.BuildModelDetail(prevOnlyID, "model-prev-pos-cur-zero", insights.ModelDetailQuery{Granularity: "day"})
	if err != nil {
		t.Fatal(err)
	}
	if prevOnlyDetail.Current.TotalTokens != "0" || prevOnlyDetail.Current.RequestCount != "0" ||
		prevOnlyDetail.CurrentComplete == nil || prevOnlyDetail.CurrentComplete.TotalTokens != "0" ||
		prevOnlyDetail.Previous == nil || prevOnlyDetail.Previous.TotalTokens != "300000" ||
		strVal(prevOnlyDetail.FirstSeen) != "2026-10-10" {
		t.Fatalf("model-prev-pos-cur-zero detail = %+v", prevOnlyDetail)
	}

	// 活跃模型 model-alpha：跳过零 token 日（2026-10-05、2026-11-29），保留正向日完整请求与成功数。
	alphaDetail, err := snap.BuildModelDetail(alphaID, "model-alpha", insights.ModelDetailQuery{Granularity: "day"})
	if err != nil {
		t.Fatal(err)
	}
	if strVal(alphaDetail.FirstSeen) != "2026-10-10" ||
		alphaDetail.Current.TotalTokens != "2500000" || alphaDetail.Current.RequestCount != "47" || alphaDetail.Current.SuccessCount != "40" ||
		alphaDetail.CurrentComplete == nil || alphaDetail.CurrentComplete.TotalTokens != "2000000" || alphaDetail.CurrentComplete.RequestCount != "40" || alphaDetail.CurrentComplete.SuccessCount != "35" ||
		alphaDetail.Previous == nil || alphaDetail.Previous.TotalTokens != "400000" || alphaDetail.Previous.RequestCount != "8" || alphaDetail.Previous.SuccessCount != "6" {
		t.Fatalf("model-alpha detail mismatch = %+v", alphaDetail)
	}
}
