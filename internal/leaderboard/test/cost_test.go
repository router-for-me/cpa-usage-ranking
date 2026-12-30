package test

import (
	"context"
	"encoding/json"
	"math"
	"strings"
	"testing"

	"cpa-usage-ranking/internal/leaderboard"
	"cpa-usage-ranking/internal/reports"
)

func TestCostCalculationFallbacksAndNoDoubleCountReasoning(t *testing.T) {
	reg := registerTestModels(t, `{
		"currency": "USD",
		"price_unit": "per_million_tokens",
		"models": [
			{"model_name": "model-priced", "alias": [], "prices": {"default": {"input": "5", "output": "25", "cache_read": "0.5", "cache_write": "6.25"}}},
			{"model_name": "model-fallback", "alias": [], "prices": {"default": {"input": "2.5", "output": "15", "cache_read": "0.25", "cache_write": null}}},
			{"model_name": "pro-nocache", "alias": [], "prices": {"default": {"input": "30", "output": "180", "cache_read": null, "cache_write": null}}},
			{"model_name": "free-flash", "alias": [], "prices": {"default": {"input": "0", "output": "0", "cache_read": "0", "cache_write": null}}},
			{"model_name": "unpriced", "alias": [], "prices": {"default": {"input": null, "output": null, "cache_read": null, "cache_write": null}}}
		]
	}`)
	pricedID := mustModelID(t, reg, "model-priced")
	fallbackID := mustModelID(t, reg, "model-fallback")
	proID := mustModelID(t, reg, "pro-nocache")
	freeID := mustModelID(t, reg, "free-flash")
	unpricedID := mustModelID(t, reg, "unpriced")

	s := snapshot()
	// id=1: 多模型组合 + 思考 Token（已含在 OutputTokens 内，不得重复计费）+ 免费与无价模型混用。
	// model-priced: uncached=300k*5 + cr=600k*0.5 + cw=100k*6.25 + out=500k*25 = (1.5 + 0.3 + 0.625 + 12.5) = $14.925
	// model-fallback (cache_write=null 回退 input=2.5): uncached=100k*2.5 + cr=200k*0.25 + cw=100k*2.5 + out=100k*15 = (0.25 + 0.05 + 0.25 + 1.5) = $2.05
	// free-flash + unpriced = $0
	// 合计 = $16.975 -> 四舍五入半入 = $16.98
	addModelRows(&s, 1, map[int64]reports.Metrics{
		pricedID: {
			TotalTokens: 1_500_000, InputTokens: 1_000_000, OutputTokens: 500_000,
			CacheReadTokens: 600_000, CacheWriteTokens: 100_000, ReasoningTokens: 400_000,
			RequestCount: 100, SuccessCount: 100,
		},
		fallbackID: {
			TotalTokens: 500_000, InputTokens: 400_000, OutputTokens: 100_000,
			CacheReadTokens: 200_000, CacheWriteTokens: 100_000, ReasoningTokens: 50_000,
			RequestCount: 50, SuccessCount: 50,
		},
		freeID: {
			TotalTokens: 5_000_000, InputTokens: 4_000_000, OutputTokens: 1_000_000,
			RequestCount: 200, SuccessCount: 200,
		},
		unpricedID: {
			TotalTokens: 2_000_000, InputTokens: 1_500_000, OutputTokens: 500_000,
			RequestCount: 100, SuccessCount: 100,
		},
	})

	// id=2: 无缓存单价（cache_read=null, cache_write=null 均回退至 input=30）。
	// 即使上报了 cache_read/cache_write，总输入 1,000,000 均按 $30/1M = $30.00，输出 100,000 按 $180/1M = $18.00 -> $48.00。
	addModelRows(&s, 2, map[int64]reports.Metrics{
		proID: {
			TotalTokens: 1_100_000, InputTokens: 1_000_000, OutputTokens: 100_000,
			CacheReadTokens: 400_000, CacheWriteTokens: 100_000, ReasoningTokens: 80_000,
			RequestCount: 20, SuccessCount: 20,
		},
	})

	// id=3: 纯免费模型 -> 不上总价榜。
	addModelRows(&s, 3, map[int64]reports.Metrics{
		freeID: {
			TotalTokens: 10_000_000, InputTokens: 9_000_000, OutputTokens: 1_000_000,
			RequestCount: 500, SuccessCount: 500,
		},
	})

	// id=4: 纯无价模型 -> 不上总价榜。
	addModelRows(&s, 4, map[int64]reports.Metrics{
		unpricedID: {
			TotalTokens: 10_000_000, InputTokens: 9_000_000, OutputTokens: 1_000_000,
			RequestCount: 500, SuccessCount: 500,
		},
	})

	// id=5: 仅有未分类 TotalTokens（input=0, output=0）-> 不猜测计费，不上总价榜。
	addModelRows(&s, 5, map[int64]reports.Metrics{
		pricedID: {
			TotalTokens: 10_000_000, InputTokens: 0, OutputTokens: 0,
			RequestCount: 10, SuccessCount: 10,
		},
	})

	// id=6: 纯 Token 上报（SuccessCount=0 但有已定价输入/输出）-> 计入总价榜 ($5.00)。
	addModelRows(&s, 6, map[int64]reports.Metrics{
		pricedID: {
			TotalTokens: 1_000_000, InputTokens: 1_000_000, OutputTokens: 0,
			RequestCount: 1, SuccessCount: 0,
		},
	})

	boards := buildWithModels(t, s, reg)
	cost := boards[leaderboard.Cost]
	if len(cost) != 3 {
		t.Fatalf("unexpected cost board length: got %d (%+v), want 3", len(cost), cost)
	}
	if cost[0].ClientID != "2" || cost[0].Rank != 1 || cost[0].Metric != "48.00" {
		t.Fatalf("rank 1 mismatch: %+v", cost[0])
	}
	if cost[1].ClientID != "1" || cost[1].Rank != 2 || cost[1].Metric != "16.98" {
		t.Fatalf("rank 2 mismatch: %+v", cost[1])
	}
	if cost[2].ClientID != "6" || cost[2].Rank != 3 || cost[2].Metric != "5.00" {
		t.Fatalf("rank 3 mismatch: %+v", cost[2])
	}
	// cost 条目不得泄露 details 对象。
	for _, entry := range cost {
		if entry.Details != nil {
			t.Fatalf("cost entry leaked details: %+v", entry)
		}
		raw, err := json.Marshal(entry)
		if err != nil {
			t.Fatal(err)
		}
		var fields map[string]json.RawMessage
		if err := json.Unmarshal(raw, &fields); err != nil {
			t.Fatal(err)
		}
		if len(fields) != 7 {
			t.Fatalf("unexpected field count in cost entry: %s", raw)
		}
	}
}

func TestCostHalfUpRoundingTiesAndTop100(t *testing.T) {
	reg := registerTestModels(t, `{
		"currency": "USD",
		"price_unit": "per_million_tokens",
		"models": [
			{"model_name": "unit-five", "alias": [], "prices": {"default": {"input": "5", "output": "25", "cache_read": "0.5", "cache_write": null}}}
		]
	}`)
	modelID := mustModelID(t, reg, "unit-five")

	// 精确半美分舍入边界：$5/1M 下，1000 tokens = $0.005 -> "0.01"；999 tokens = $0.004995 -> "0.00"；
	// 2999 tokens = $0.014995 -> "0.01"（与 1000 tokens 发布值并列）；3000 tokens = $0.015 -> "0.02"。
	s := snapshot()
	addModelRows(&s, 1, map[int64]reports.Metrics{modelID: {TotalTokens: 3000, InputTokens: 3000, RequestCount: 1, SuccessCount: 1}})
	addModelRows(&s, 2, map[int64]reports.Metrics{modelID: {TotalTokens: 2999, InputTokens: 2999, RequestCount: 1, SuccessCount: 1}})
	addModelRows(&s, 3, map[int64]reports.Metrics{modelID: {TotalTokens: 1000, InputTokens: 1000, RequestCount: 1, SuccessCount: 1}})
	addModelRows(&s, 4, map[int64]reports.Metrics{modelID: {TotalTokens: 999, InputTokens: 999, RequestCount: 1, SuccessCount: 1}})
	addModelRows(&s, 5, map[int64]reports.Metrics{modelID: {TotalTokens: 1, InputTokens: 1, RequestCount: 1, SuccessCount: 1}})

	rows := buildWithModels(t, s, reg)[leaderboard.Cost]
	if len(rows) != 5 {
		t.Fatalf("got %d rows: %+v", len(rows), rows)
	}
	want := []struct {
		id     string
		rank   int
		metric string
	}{
		{"1", 1, "0.02"},
		{"2", 2, "0.01"},
		{"3", 2, "0.01"},
		{"4", 4, "0.00"},
		{"5", 4, "0.00"},
	}
	for i, w := range want {
		if rows[i].ClientID != w.id || rows[i].Rank != w.rank || rows[i].Metric != w.metric {
			t.Fatalf("row[%d] = %+v, want %+v", i, rows[i], w)
		}
	}

	// 超过 100 名不再截断，且保留稳定 client_id 并列排序。
	s102 := snapshot()
	for id := int64(1); id <= 102; id++ {
		toks := int64(1_000_000)
		if id == 102 {
			toks = 2_000_000
		}
		addModelRows(&s102, id, map[int64]reports.Metrics{modelID: {TotalTokens: toks, InputTokens: toks, RequestCount: 1, SuccessCount: 1}})
	}
	allCost := buildWithModels(t, s102, reg)[leaderboard.Cost]
	if len(allCost) != 102 || allCost[0].ClientID != "102" || allCost[0].Metric != "10.00" || allCost[1].Rank != 2 || allCost[1].ClientID != "1" || allCost[101].Rank != 2 || allCost[101].ClientID != "101" {
		t.Fatalf("full cost ranking mismatch: len=%d first=%+v second=%+v last=%+v", len(allCost), allCost[0], allCost[1], allCost[len(allCost)-1])
	}
}

func TestCostFallbackWhenNoRegistryOrNonConservingOrLimited(t *testing.T) {
	reg := registerTestModels(t, `{
		"currency": "USD",
		"price_unit": "per_million_tokens",
		"models": [
			{"model_name": "model-priced", "alias": [], "prices": {"default": {"input": "5", "output": "25", "cache_read": "0.5", "cache_write": "6.25"}}}
		]
	}`)
	pricedID := mustModelID(t, reg, "model-priced")

	// 1. registry == nil 时总价榜为空但不报错。
	s := snapshot()
	addModelRows(&s, 1, map[int64]reports.Metrics{pricedID: {TotalTokens: 1_000_000, InputTokens: 1_000_000, RequestCount: 10, SuccessCount: 10}})
	if got := build(t, s)[leaderboard.Cost]; len(got) != 0 {
		t.Fatalf("expected empty cost board with nil registry, got %+v", got)
	}

	// 2. 仅有 model_id=0 总计（例如 ModelRowsLimited 降级或已结单日）时不伪造费用。
	sTotalsOnly := snapshot()
	add(&sTotalsOnly, 1, reports.Metrics{TotalTokens: 1_000_000, InputTokens: 1_000_000, RequestCount: 10, SuccessCount: 10})
	if got := buildWithModels(t, sTotalsOnly, reg)[leaderboard.Cost]; len(got) != 0 {
		t.Fatalf("expected empty cost board for totals-only snapshot, got %+v", got)
	}

	// 3. 明细行超过 model_id=0 总计不守恒时回退 model_id=0，不按超额明细计费。
	sBad := snapshot()
	add(&sBad, 1, reports.Metrics{TotalTokens: 1_000_000, InputTokens: 1_000_000, RequestCount: 10, SuccessCount: 10})
	sBad.ModelRows[1] = map[int64]reports.Metrics{
		pricedID: {TotalTokens: 1_000_001, InputTokens: 1_000_001, RequestCount: 10, SuccessCount: 10},
	}
	if got := buildWithModels(t, sBad, reg)[leaderboard.Cost]; len(got) != 0 {
		t.Fatalf("non-conserving model rows should fall back and not price inflated rows: %+v", got)
	}

	// 4. 部分未归属余量（合法子集）：仅对已归属的 model_id>0 明细计价，不重复计费也不报错。
	sPartial := snapshot()
	add(&sPartial, 1, reports.Metrics{TotalTokens: 2_000_000, InputTokens: 2_000_000, RequestCount: 20, SuccessCount: 20})
	sPartial.ModelRows[1] = map[int64]reports.Metrics{
		pricedID: {TotalTokens: 1_000_000, InputTokens: 1_000_000, RequestCount: 10, SuccessCount: 10},
	}
	partialCost := buildWithModels(t, sPartial, reg)[leaderboard.Cost]
	if len(partialCost) != 1 || partialCost[0].Metric != "5.00" {
		t.Fatalf("partial residual cost = %+v, want 5.00", partialCost)
	}
}

func TestCostClampingAndExtremeBoundaries(t *testing.T) {
	hugeDigits := strings.Repeat("9", 400)
	tinyDecimal := "0." + strings.Repeat("0", 30) + "1"
	reg := registerTestModels(t, `{
		"currency": "USD",
		"price_unit": "per_million_tokens",
		"models": [
			{"model_name": "model-priced", "alias": [], "prices": {"default": {"input": "5", "output": "25", "cache_read": "0.5", "cache_write": "6.25"}}},
			{"model_name": "pro", "alias": [], "prices": {"default": {"input": "30", "output": "180", "cache_read": null, "cache_write": null}}},
			{"model_name": "high-prec", "alias": [], "prices": {"default": {"input": "0.000000000005", "output": "0.000000000025", "cache_read": null, "cache_write": null}}},
			{"model_name": "huge-price", "alias": [], "prices": {"default": {"input": "`+hugeDigits+`", "output": "0", "cache_read": null, "cache_write": null}}},
			{"model_name": "tiny-price", "alias": [], "prices": {"default": {"input": "`+tinyDecimal+`", "output": "0", "cache_read": null, "cache_write": null}}}
		]
	}`)
	pricedID := mustModelID(t, reg, "model-priced")
	proID := mustModelID(t, reg, "pro")
	highPrecID := mustModelID(t, reg, "high-prec")
	hugeID := mustModelID(t, reg, "huge-price")
	tinyID := mustModelID(t, reg, "tiny-price")

	// 1. 越界缓存计数（cache_read + cache_write > input_tokens）必须安全钳制，绝不产生负费用。
	sClamp := snapshot()
	addModelRows(&sClamp, 1, map[int64]reports.Metrics{
		pricedID: {
			TotalTokens: 1_000_000, InputTokens: 1_000_000, OutputTokens: 0,
			CacheReadTokens: 800_000, CacheWriteTokens: 500_000, // cw 被钳制至 200_000，uncached=0
			RequestCount: 10, SuccessCount: 10,
		},
	})
	// 800k*0.5 + 200k*6.25 = 0.40 + 1.25 = $1.65
	if got := buildWithModels(t, sClamp, reg)[leaderboard.Cost]; len(got) != 1 || got[0].Metric != "1.65" {
		t.Fatalf("clamped cost = %+v, want 1.65", got)
	}

	// 2. MaxInt64 Token 边界（精确到美分，不经 float64 丢精度）。
	// 9223372036854775807 * 180 / 1,000,000 = 1660206966633859.64526 -> "1660206966633859.65"
	sMax := snapshot()
	addModelRows(&sMax, 1, map[int64]reports.Metrics{
		proID: {
			TotalTokens: math.MaxInt64, InputTokens: 0, OutputTokens: math.MaxInt64,
			RequestCount: 100, SuccessCount: 100,
		},
	})
	if got := buildWithModels(t, sMax, reg)[leaderboard.Cost]; len(got) != 1 || got[0].Metric != "1660206966633859.65" {
		t.Fatalf("MaxInt64 cost = %+v, want 1660206966633859.65", got)
	}

	// 3. 超长精度（>9 位小数）、400 位超大单价（big.Int 回退）与极小正单价（>24 位小数）联合排序。
	sBig := snapshot()
	// id=1: 400-digit * 1M tokens / 1M = hugeDigits + ".00"
	addModelRows(&sBig, 1, map[int64]reports.Metrics{
		hugeID: {TotalTokens: 1_000_000, InputTokens: 1_000_000, RequestCount: 1, SuccessCount: 1},
	})
	// id=2: 10^18 tokens * $0.000000000005 / 1M = 5 * 10^(18-12-6) = $5.00
	addModelRows(&sBig, 2, map[int64]reports.Metrics{
		highPrecID: {TotalTokens: 1_000_000_000_000_000_000, InputTokens: 1_000_000_000_000_000_000, RequestCount: 1, SuccessCount: 1},
	})
	// id=3: 10^15 tokens * $0.000000000005 / 1M = $0.005 -> exact half-up "0.01"
	addModelRows(&sBig, 3, map[int64]reports.Metrics{
		highPrecID: {TotalTokens: 1_000_000_000_000_000, InputTokens: 1_000_000_000_000_000, RequestCount: 1, SuccessCount: 1},
	})
	// id=4: tiny positive (>24 fractional digits) -> valid, rounds to "0.00"
	addModelRows(&sBig, 4, map[int64]reports.Metrics{
		tinyID: {TotalTokens: 100, InputTokens: 100, RequestCount: 1, SuccessCount: 1},
	})
	bigRows := buildWithModels(t, sBig, reg)[leaderboard.Cost]
	if len(bigRows) != 4 {
		t.Fatalf("extreme cost rows = %+v", bigRows)
	}
	if bigRows[0].ClientID != "1" || bigRows[0].Rank != 1 || bigRows[0].Metric != hugeDigits+".00" {
		t.Fatalf("huge price row = %+v", bigRows[0])
	}
	if bigRows[1].ClientID != "2" || bigRows[1].Rank != 2 || bigRows[1].Metric != "5.00" {
		t.Fatalf("high-prec row = %+v, want 5.00", bigRows[1])
	}
	if bigRows[2].ClientID != "3" || bigRows[2].Rank != 3 || bigRows[2].Metric != "0.01" {
		t.Fatalf("high-prec half-up row = %+v, want 0.01", bigRows[2])
	}
	if bigRows[3].ClientID != "4" || bigRows[3].Rank != 4 || bigRows[3].Metric != "0.00" {
		t.Fatalf("tiny positive row = %+v, want 0.00", bigRows[3])
	}

	// 4. 已取消上下文立刻返回错误。
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := leaderboard.BuildWithModels(ctx, sBig, reg); err == nil {
		t.Fatal("canceled build with models succeeded")
	}
}

func TestCostExcludedForIncompatibleCatalogCurrencyOrUnit(t *testing.T) {
	cases := []struct {
		name string
		raw  string
	}{
		{
			name: "EUR currency",
			raw:  `{"currency":"EUR","price_unit":"per_million_tokens","models":[{"model_name":"alpha","alias":[],"prices":{"default":{"input":"5","output":"25","cache_read":"0.5","cache_write":null}}}]}`,
		},
		{
			name: "per_1k_tokens unit",
			raw:  `{"currency":"USD","price_unit":"per_1k_tokens","models":[{"model_name":"alpha","alias":[],"prices":{"default":{"input":"0.005","output":"0.025","cache_read":"0.0005","cache_write":null}}}]}`,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			reg := registerTestModels(t, tc.raw)
			alphaID := mustModelID(t, reg, "alpha")
			s := snapshot()
			addModelRows(&s, 1, map[int64]reports.Metrics{
				alphaID: {
					TotalTokens: 1_500_000, InputTokens: 1_000_000, OutputTokens: 500_000,
					CacheReadTokens: 200_000, RequestCount: 100, SuccessCount: 100,
				},
			})
			boards := buildWithModels(t, s, reg)
			if len(boards[leaderboard.Cost]) != 0 {
				t.Fatalf("expected empty cost board for incompatible catalog (%s), got %+v", tc.name, boards[leaderboard.Cost])
			}
			if len(boards[leaderboard.Usage]) != 1 || len(boards[leaderboard.Overall]) != 1 {
				t.Fatalf("usage/overall should remain available for %s: usage=%d overall=%d", tc.name, len(boards[leaderboard.Usage]), len(boards[leaderboard.Overall]))
			}
		})
	}
}

func TestExactCostUnroundedAccumulationAndCacheSavings(t *testing.T) {
	reg := registerTestModels(t, `{
		"currency": "USD",
		"price_unit": "per_million_tokens",
		"models": [
			{"model_name": "model-alpha", "alias": [], "prices": {"default": {"input": "5", "output": "25", "cache_read": "0.5", "cache_write": "6.25"}}},
			{"model_name": "model-nocache", "alias": [], "prices": {"default": {"input": "30", "output": "180", "cache_read": null, "cache_write": null}}},
			{"model_name": "free-cache", "alias": [], "prices": {"default": {"input": "0", "output": "0", "cache_read": "0", "cache_write": null}}},
			{"model_name": "high-prec", "alias": [], "prices": {"default": {"input": "0.000000000004", "output": "0", "cache_read": "0.000000000001", "cache_write": null}}}
		]
	}`)
	alphaMeta, ok := reg.PricingMeta(mustModelID(t, reg, "model-alpha"))
	if !ok || !alphaMeta.ExplicitCacheRead {
		t.Fatalf("model-alpha pricing meta = %+v, ok=%v", alphaMeta, ok)
	}
	proMeta, ok := reg.PricingMeta(mustModelID(t, reg, "model-nocache"))
	if !ok || proMeta.ExplicitCacheRead {
		t.Fatalf("model-nocache must keep fallback CacheRead but ExplicitCacheRead=false: %+v, ok=%v", proMeta, ok)
	}
	freeMeta, ok := reg.PricingMeta(mustModelID(t, reg, "free-cache"))
	if !ok || !freeMeta.ExplicitCacheRead {
		t.Fatalf("free-cache pricing meta = %+v, ok=%v", freeMeta, ok)
	}
	hpMeta, ok := reg.PricingMeta(mustModelID(t, reg, "high-prec"))
	if !ok {
		t.Fatal("missing high-prec pricing meta")
	}

	// 单日 800 tokens * $5/1M = $0.004 -> 单独格式化为 "0.00"；两笔未舍入累加为 $0.008 -> 格式化为 "0.01"。
	c1 := leaderboard.MetricsCost(reports.Metrics{TotalTokens: 800, InputTokens: 800, RequestCount: 1}, alphaMeta)
	if c1.FormatUSD() != "0.00" {
		t.Fatalf("single unrounded cost = %q, want 0.00", c1.FormatUSD())
	}
	var sum leaderboard.ExactCost
	sum.Add(c1)
	sum.Add(c1)
	if sum.FormatUSD() != "0.01" {
		t.Fatalf("accumulated unrounded cost = %q, want 0.01", sum.FormatUSD())
	}
	if sum.Cmp(c1) <= 0 {
		t.Fatalf("expected sum > c1, got cmp=%d", sum.Cmp(c1))
	}

	// big.Int 路径（>9 位小数）的 Add 不得改写原始不可变快照值。
	hp1 := leaderboard.MetricsCost(reports.Metrics{TotalTokens: 1_000_000_000_000_000, InputTokens: 1_000_000_000_000_000, RequestCount: 1}, hpMeta)
	if hp1.FormatUSD() != "0.00" {
		t.Fatalf("hp1 = %q, want 0.00", hp1.FormatUSD())
	}
	hpSum := hp1
	hpSum.Add(hp1)
	if hpSum.FormatUSD() != "0.01" {
		t.Fatalf("hpSum = %q, want 0.01", hpSum.FormatUSD())
	}
	if hp1.FormatUSD() != "0.00" {
		t.Fatalf("hp1 mutated by Add: got %q, want 0.00", hp1.FormatUSD())
	}

	// 缓存节省：model-alpha 600,000 * (5 - 0.5) / 1,000,000 = $2.70。
	if saved, ok := leaderboard.CacheSavingsUSD(600_000, alphaMeta); !ok || saved != "2.70" {
		t.Fatalf("model-alpha cache savings = (%q, %v), want (2.70, true)", saved, ok)
	}
	// model-nocache 原始 cache_read 为 null，即使 PricingMeta 回退到了 input，缓存节省也必须返回缺价。
	if saved, ok := leaderboard.CacheSavingsUSD(600_000, proMeta); ok {
		t.Fatalf("model-nocache cache savings should be missing, got (%q, true)", saved)
	}
	// 显式免费模型缓存节省为 "0.00"。
	if saved, ok := leaderboard.CacheSavingsUSD(600_000, freeMeta); !ok || saved != "0.00" {
		t.Fatalf("free-cache savings = (%q, %v), want (0.00, true)", saved, ok)
	}
}
