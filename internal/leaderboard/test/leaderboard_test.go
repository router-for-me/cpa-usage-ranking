package test

import (
	"context"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"testing"

	"cpa-usage-ranking/internal/leaderboard"
	"cpa-usage-ranking/internal/models"
	"cpa-usage-ranking/internal/periods"
	"cpa-usage-ranking/internal/reports"
	"cpa-usage-ranking/internal/statistics"
	"cpa-usage-ranking/internal/storage"
)

func snapshot() statistics.Snapshot {
	return statistics.Snapshot{
		Kind:      periods.Day,
		Rows:      map[int64]reports.Metrics{},
		ModelRows: map[int64]map[int64]reports.Metrics{},
		Profiles:  map[int64]statistics.Profile{},
	}
}

func add(s *statistics.Snapshot, id int64, m reports.Metrics) {
	s.Rows[id] = m
	s.Profiles[id] = statistics.Profile{DisplayName: "相同昵称", AvatarID: 1}
}

func addModelRows(s *statistics.Snapshot, id int64, byModel map[int64]reports.Metrics) {
	var total reports.Metrics
	for _, m := range byModel {
		merged, ok := reports.AddMetrics(total, m)
		if !ok {
			panic("test metrics overflow")
		}
		total = merged
	}
	s.Rows[id] = total
	s.ModelRows[id] = byModel
	s.Profiles[id] = statistics.Profile{DisplayName: "seat-" + strconv.FormatInt(id, 10), AvatarID: 1}
}

func build(t *testing.T, s statistics.Snapshot) map[string][]leaderboard.Entry {
	t.Helper()
	b, err := leaderboard.Build(context.Background(), s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func buildWithModels(t *testing.T, s statistics.Snapshot, reg *models.Registry) map[string][]leaderboard.Entry {
	t.Helper()
	b, err := leaderboard.BuildWithModels(context.Background(), s, reg)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func find(t *testing.T, rows []leaderboard.Entry, id int64) leaderboard.Entry {
	t.Helper()
	for _, row := range rows {
		if row.ClientID == strconv.FormatInt(id, 10) {
			return row
		}
	}
	t.Fatalf("missing id %d in %+v", id, rows)
	return leaderboard.Entry{}
}

func parseScore(t *testing.T, metric string) float64 {
	t.Helper()
	v, err := strconv.ParseFloat(metric, 64)
	if err != nil || math.IsNaN(v) || math.IsInf(v, 0) {
		t.Fatalf("invalid or non-finite score %q: %v", metric, err)
	}
	return v
}

func registerTestModels(t *testing.T, catalogJSON string) *models.Registry {
	t.Helper()
	ctx := context.Background()
	dir := t.TempDir()
	db, err := storage.Open(ctx, filepath.Join(dir, "models.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	if err := storage.InitSchema(ctx, db.Writer); err != nil {
		t.Fatal(err)
	}
	catPath := filepath.Join(dir, "models.json")
	if err := os.WriteFile(catPath, []byte(catalogJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	cat, err := models.Load(catPath)
	if err != nil {
		t.Fatal(err)
	}
	reg, err := models.Register(ctx, db.Writer, cat)
	if err != nil {
		t.Fatal(err)
	}
	return reg
}

func mustModelID(t *testing.T, reg *models.Registry, name string) int64 {
	t.Helper()
	id, ok := reg.CanonicalID(name)
	if !ok {
		t.Fatalf("missing model %q", name)
	}
	return id
}

func TestLowSamplesMissingAndLegacyZero(t *testing.T) {
	s := snapshot()
	// id=1 有真实规模与正 TTFT；id=2/3/5 为零输出纯失败席位应被排除；id=4 有 token 但零成功（总榜 0.00，仍保留在 usage）。
	add(&s, 1, reports.Metrics{RequestCount: 500, SuccessCount: 500, TotalTokens: 50_000_000, InputTokens: 45_000_000, OutputTokens: 5_000_000, TTFTSamples: 500, TTFTSumMS: 50000})
	add(&s, 2, reports.Metrics{RequestCount: 10})
	add(&s, 3, reports.Metrics{RequestCount: 10, TTFTSamples: 10, LatencySamples: 10, LatencySumMS: 334055})
	add(&s, 4, reports.Metrics{RequestCount: 1, TotalTokens: 1, TTFTSamples: 1})
	add(&s, 5, reports.Metrics{RequestCount: 10, TTFTSamples: 10, TTFTSumMS: 50})
	b := build(t, s)
	if len(b[leaderboard.Overall]) != 2 {
		t.Fatalf("unexpected overall candidates: %+v", b[leaderboard.Overall])
	}
	// id=5 被排除后不会污染 TTFT 基准；验证排除前后 id=1 得分严格一致。
	scoreWithExcluded := find(t, b[leaderboard.Overall], 1).Metric
	delete(s.Rows, 5)
	delete(s.Profiles, 5)
	scoreWithoutExcluded := find(t, build(t, s)[leaderboard.Overall], 1).Metric
	if scoreWithExcluded != scoreWithoutExcluded {
		t.Fatalf("excluded zero-output seat affected score: with=%s without=%s", scoreWithExcluded, scoreWithoutExcluded)
	}
	if got := find(t, b[leaderboard.Overall], 4).Metric; got != "0.00" {
		t.Fatalf("zero-success seat overall score = %s, want 0.00", got)
	}
	if len(b[leaderboard.Usage]) != 2 || len(b[leaderboard.Cache]) != 1 || b[leaderboard.Cache][0].Metric != "0.00" {
		t.Fatal(b)
	}
	if len(b[leaderboard.TTFT]) != 1 || b[leaderboard.TTFT][0].ClientID != "1" || b[leaderboard.TTFT][0].Metric != "100.00" {
		t.Fatal(b[leaderboard.TTFT])
	}
	if len(b[leaderboard.Success]) != 1 {
		t.Fatal(b[leaderboard.Success])
	}
	if find(t, b[leaderboard.Overall], 1).DisplayName != find(t, b[leaderboard.Overall], 4).DisplayName {
		t.Fatal("names changed")
	}
}

func TestCacheRationalHalfUpAndInt64Boundary(t *testing.T) {
	s := snapshot()
	add(&s, 1, reports.Metrics{RequestCount: 1, SuccessCount: 1, TotalTokens: 800, InputTokens: 800, CacheReadTokens: 201})
	b := build(t, s)
	if got := b[leaderboard.Cache][0].Metric; got != "25.13" {
		t.Fatal(got)
	}
	s = snapshot()
	scale := int64(math.MaxInt64 / 800)
	add(&s, 1, reports.Metrics{RequestCount: 1000, SuccessCount: 1000, TotalTokens: 800 * scale, InputTokens: 800 * scale, CacheReadTokens: 201 * scale})
	b = build(t, s)
	if b[leaderboard.Cache][0].Metric != "25.13" {
		t.Fatal(b[leaderboard.Cache][0])
	}
	if sc := parseScore(t, b[leaderboard.Overall][0].Metric); sc <= 40 || sc > 100 {
		t.Fatalf("int64 boundary overall score out of bounds: %v", sc)
	}
	s = snapshot()
	add(&s, 1, reports.Metrics{RequestCount: 1000, SuccessCount: 1000, TotalTokens: math.MaxInt64, InputTokens: math.MaxInt64, CacheReadTokens: math.MaxInt64})
	b = build(t, s)
	if got := b[leaderboard.Cache][0].Metric; got != "100.00" {
		t.Fatal(got)
	}
	if sc := parseScore(t, b[leaderboard.Overall][0].Metric); sc <= 70 || sc > 100 {
		t.Fatalf("MaxInt64 overall score out of bounds: %v", sc)
	}
}

func TestCacheHalfUpTiesUseDisplayedPrecision(t *testing.T) {
	s := snapshot()
	add(&s, 1, reports.Metrics{RequestCount: 1, TotalTokens: 800, InputTokens: 800, CacheReadTokens: 201})
	add(&s, 2, reports.Metrics{RequestCount: 1, TotalTokens: 10000, InputTokens: 10000, CacheReadTokens: 2513})
	add(&s, 3, reports.Metrics{RequestCount: 1, TotalTokens: 10000, InputTokens: 10000, CacheReadTokens: 2512})
	rows := build(t, s)[leaderboard.Cache]
	if rows[0].ClientID != "1" || rows[0].Metric != "25.13" || rows[1].Rank != 1 || rows[2].Rank != 3 || rows[2].Metric != "25.12" {
		t.Fatal(rows)
	}
}

func TestWilsonSuccessOrderingAndOverallReliability(t *testing.T) {
	s := snapshot()
	// 同等高规模：id=1 仅有少量请求（10 次 100%），id=2 有 1000 次 100%，id=3 有 1000 次 85%。
	add(&s, 1, reports.Metrics{RequestCount: 10, SuccessCount: 10, TotalTokens: 100_000_000, InputTokens: 90_000_000, OutputTokens: 10_000_000})
	add(&s, 2, reports.Metrics{RequestCount: 1000, SuccessCount: 1000, TotalTokens: 100_000_000, InputTokens: 90_000_000, OutputTokens: 10_000_000})
	add(&s, 3, reports.Metrics{RequestCount: 1000, SuccessCount: 850, TotalTokens: 100_000_000, InputTokens: 90_000_000, OutputTokens: 10_000_000})
	b := build(t, s)
	if len(b[leaderboard.Success]) != 3 || find(t, b[leaderboard.Success], 2).Rank != 1 || find(t, b[leaderboard.Success], 1).Rank <= find(t, b[leaderboard.Success], 2).Rank {
		t.Fatal(b[leaderboard.Success])
	}
	if find(t, b[leaderboard.Overall], 2).Rank != 1 {
		t.Fatalf("stable large-sample seat did not rank #1: %+v", b[leaderboard.Overall])
	}
	s2 := parseScore(t, find(t, b[leaderboard.Overall], 2).Metric)
	s3 := parseScore(t, find(t, b[leaderboard.Overall], 3).Metric)
	if s2-s3 < 10.0 {
		t.Fatalf("expected strong reliability separation between 100%% and 85%% (got %.2f vs %.2f)", s2, s3)
	}
}

func TestExactIntegersTiesPrecisionAndFullRankingBeyond100(t *testing.T) {
	s := snapshot()
	for id := int64(1); id <= 102; id++ {
		add(&s, id, reports.Metrics{RequestCount: 1, SuccessCount: 1, TotalTokens: 9007199254740993, InputTokens: 10000, CacheReadTokens: 1000, TTFTSamples: 1, TTFTSumMS: 10.004})
	}
	m := s.Rows[102]
	m.TotalTokens++
	m.CacheReadTokens = 1001
	m.TTFTSumMS = 10.006
	s.Rows[102] = m
	b := build(t, s)
	rows := b[leaderboard.Usage]
	if len(rows) != 102 || rows[0].ClientID != "102" || rows[0].Metric != "9007199254740994" || rows[1].Rank != 2 || rows[99].Rank != 2 || rows[99].ClientID != "99" || rows[101].Rank != 2 || rows[101].ClientID != "101" {
		t.Fatal(len(rows), rows[0], rows[1], rows[99], rows[101])
	}
	if find(t, b[leaderboard.Cache], 102).Rank != 1 || find(t, b[leaderboard.TTFT], 1).Rank != 1 {
		t.Fatal("bad decimal ordering")
	}
	// 真实不同值但同一两位显示值并列；1,1,3 跳号。
	s = snapshot()
	for i, v := range []float64{10.001, 10.004, 10.006} {
		add(&s, int64(i+1), reports.Metrics{RequestCount: 1, SuccessCount: 1, TTFTSamples: 1, TTFTSumMS: v})
	}
	rows = build(t, s)[leaderboard.TTFT]
	if rows[0].Rank != 1 || rows[1].Rank != 1 || rows[2].Rank != 3 || rows[2].Metric != "10.01" {
		t.Fatal(rows)
	}
}

func TestReferencesUseAllCandidatesBeyond100(t *testing.T) {
	// 保持候选池人数完全不变，仅将排名第 101 的席位 #101 的 TTFT 从 8000ms 改为 100ms，
	// 严格验证排名在 100 名之后的席位既完整保留在全量榜单中，也正常参与延迟基准定标。
	buildWithSeat101TTFT := func(ttft101 float64) []leaderboard.Entry {
		s := snapshot()
		for id := int64(1); id <= 101; id++ {
			ttft := 8000.0
			reqs := int64(200)
			succ := int64(200)
			toks := int64(20_000_000)
			if id == 101 {
				ttft = ttft101
				reqs = 1000
				succ = 750
				toks = 1_000_000
			}
			add(&s, id, reports.Metrics{
				RequestCount: reqs, SuccessCount: succ,
				TotalTokens: toks, InputTokens: toks,
				TTFTSamples: succ, TTFTSumMS: ttft * float64(succ),
			})
		}
		entries := build(t, s)[leaderboard.Overall]
		if len(entries) != 101 {
			t.Fatalf("len=%d want 101", len(entries))
		}
		seat101 := find(t, entries, 101)
		if seat101.Rank <= 100 {
			t.Fatalf("expected seat 101 to rank outside Top 100, got rank=%d", seat101.Rank)
		}
		return entries
	}
	fastRef := buildWithSeat101TTFT(100.0)
	slowRef := buildWithSeat101TTFT(8000.0)
	scoreFastRef := parseScore(t, find(t, fastRef, 1).Metric)
	scoreSlowRef := parseScore(t, find(t, slowRef, 1).Metric)
	if scoreFastRef >= scoreSlowRef {
		t.Fatalf("candidate #101 did not enter latency baseline: fastRef=%.2f slowRef=%.2f", scoreFastRef, scoreSlowRef)
	}
}

func TestInvalidAndExtremeMeasurements(t *testing.T) {
	s := snapshot()
	add(&s, 1, reports.Metrics{TotalTokens: 1, RequestCount: 1, SuccessCount: 1, TTFTSamples: 1, TTFTSumMS: math.MaxFloat64})
	add(&s, 2, reports.Metrics{TotalTokens: 1, RequestCount: 1, SuccessCount: 1, TTFTSamples: 1, TTFTSumMS: math.MaxFloat64 / 2})
	add(&s, 3, reports.Metrics{TotalTokens: 1, OutputTokens: 1, RequestCount: 1, SuccessCount: 1, LatencySamples: 1, LatencySumMS: math.SmallestNonzeroFloat64})
	b := build(t, s)
	if b[leaderboard.TTFT][0].ClientID != "2" || find(t, b[leaderboard.Overall], 3).Details.LatencyMeanMS == nil || *find(t, b[leaderboard.Overall], 3).Details.LatencyMeanMS != "0.00" {
		t.Fatal(b[leaderboard.TTFT][0], find(t, b[leaderboard.Overall], 3))
	}
	for _, entry := range b[leaderboard.Overall] {
		sc := parseScore(t, entry.Metric)
		if math.IsNaN(sc) || math.IsInf(sc, 0) || sc < 0 || sc > 100 {
			t.Fatalf("invalid extreme overall score: %+v", entry)
		}
	}
	delete(s.Profiles, 1)
	if _, err := leaderboard.Build(context.Background(), s); err == nil {
		t.Fatal("missing profile accepted")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := leaderboard.Build(ctx, s); err == nil {
		t.Fatal("canceled build accepted")
	}
}

func TestClampedInconsistentMetricsNeverPanicOrFail(t *testing.T) {
	s := snapshot()
	// 极端越界分子（包括 MaxInt64 / 1）在 roundRatio 与 FCIS 中必须安全钳制到上限，不得触发 panic 或 NaN。
	add(&s, 1, reports.Metrics{
		TotalTokens:     100,
		InputTokens:     1,
		CacheReadTokens: math.MaxInt64,
		RequestCount:    2,
		SuccessCount:    10,
		TTFTSamples:     5,
		TTFTSumMS:       250,
	})
	add(&s, 2, reports.Metrics{
		TotalTokens:     50,
		InputTokens:     10,
		CacheReadTokens: 20,
		RequestCount:    1,
		SuccessCount:    1,
		TTFTSamples:     0,
		TTFTSumMS:       123,
	})
	b := build(t, s)
	row1 := find(t, b[leaderboard.Overall], 1)
	if row1.Details == nil || row1.Details.SuccessRate != "100.00" || row1.Details.CacheReadRate == nil || *row1.Details.CacheReadRate != "100.00" {
		t.Fatalf("row1 details not clamped: %+v", row1.Details)
	}
	if find(t, b[leaderboard.Cache], 1).Metric != "100.00" || find(t, b[leaderboard.Cache], 2).Metric != "100.00" {
		t.Fatalf("cache board not clamped: %+v", b[leaderboard.Cache])
	}
	row2 := find(t, b[leaderboard.Overall], 2)
	if row2.Details == nil || row2.Details.TTFTMeanMS != nil {
		t.Fatalf("zero-sample residual TTFT should be nil: %+v", row2.Details)
	}
}

func TestFCISModelTiersNonCacheableAndFreeModelAntiFarming(t *testing.T) {
	reg := registerTestModels(t, `{
		"currency": "USD",
		"price_unit": "per_million_tokens",
		"models": [
			{"model_name": "model-free-flash", "alias": [], "prices": {"default": {"input": "0", "output": "0", "cache_read": "0", "cache_write": null}}},
			{"model_name": "free-nocache", "alias": [], "prices": {"default": {"input": "0", "output": "0", "cache_read": null, "cache_write": null}}},
			{"model_name": "model-coder", "alias": [], "prices": {"default": {"input": "1", "output": "5", "cache_read": "0.1", "cache_write": "1.25"}}},
			{"model_name": "model-frontier", "alias": [], "prices": {"default": {"input": "5", "output": "25", "cache_read": "0.5", "cache_write": "6.25"}}},
			{"model_name": "model-nocache", "alias": [], "prices": {"default": {"input": "30", "output": "180", "cache_read": null, "cache_write": null}}}
		]
	}`)
	freeID := mustModelID(t, reg, "model-free-flash")
	freeNoCacheID := mustModelID(t, reg, "free-nocache")
	coderID := mustModelID(t, reg, "model-coder")
	frontierID := mustModelID(t, reg, "model-frontier")
	proID := mustModelID(t, reg, "model-nocache")

	s := snapshot()
	// id=1: 前沿 Agent 正常重度研发（frontier 模型, 4B tokens, 99.8% 成功, 97% 缓存, 5s TTFT）
	addModelRows(&s, 1, map[int64]reports.Metrics{
		frontierID: {
			TotalTokens: 4_050_000_000, InputTokens: 4_000_000_000, OutputTokens: 50_000_000,
			CacheReadTokens: 3_880_000_000, ReasoningTokens: 12_000_000,
			RequestCount: 30_000, SuccessCount: 29_940,
			TTFTSamples: 30_000, TTFTSumMS: 30_000 * 5000,
			LatencySamples: 30_000, LatencySumMS: 30_000 * 10500,
		},
	})
	// id=2: 免费 Flash 刷量（4.5B raw tokens 但 99% 缓存、几乎无输出、标价 $0、240ms TTFT）
	addModelRows(&s, 2, map[int64]reports.Metrics{
		freeID: {
			TotalTokens: 4_504_500_000, InputTokens: 4_500_000_000, OutputTokens: 4_500_000,
			CacheReadTokens: 4_455_000_000,
			RequestCount:    50_000, SuccessCount: 49_950,
			TTFTSamples: 50_000, TTFTSumMS: 50_000 * 240,
			LatencySamples: 50_000, LatencySumMS: 50_000 * 580,
		},
	})
	// id=3: 开源编码模型团队（1.5B, 99.1% 成功, 90% 缓存）
	addModelRows(&s, 3, map[int64]reports.Metrics{
		coderID: {
			TotalTokens: 1_505_000_000, InputTokens: 1_460_000_000, OutputTokens: 45_000_000,
			CacheReadTokens: 1_314_000_000, ReasoningTokens: 5_000_000,
			RequestCount: 18_000, SuccessCount: 17_840,
			TTFTSamples: 18_000, TTFTSumMS: 18_000 * 2150,
			LatencySamples: 18_000, LatencySumMS: 18_000 * 6450,
		},
	})
	// id=4: 深度推理架构师（纯 model-nocache 无缓存支持, 180M tokens 中 60M 输出, 15s TTFT, 99.2% 成功）
	addModelRows(&s, 4, map[int64]reports.Metrics{
		proID: {
			TotalTokens: 180_000_000, InputTokens: 120_000_000, OutputTokens: 60_000_000,
			ReasoningTokens: 45_000_000,
			RequestCount:    4_000, SuccessCount: 3_968,
			TTFTSamples: 4_000, TTFTSumMS: 4_000 * 15000,
			LatencySamples: 4_000, LatencySumMS: 4_000 * 45000,
		},
	})

	b := buildWithModels(t, s, reg)
	overall := b[leaderboard.Overall]
	sFrontier := parseScore(t, find(t, overall, 1).Metric)
	sFree := parseScore(t, find(t, overall, 2).Metric)
	sCoder := parseScore(t, find(t, overall, 3).Metric)
	sPro := parseScore(t, find(t, overall, 4).Metric)

	if find(t, overall, 1).Rank != 1 {
		t.Fatalf("frontier agent should beat free-model token farmer: frontier=%.2f free=%.2f coder=%.2f pro=%.2f", sFrontier, sFree, sCoder, sPro)
	}
	if sFrontier-sFree < 5.0 {
		t.Fatalf("expected clear lead of frontier agent over free flash farmer: frontier=%.2f free=%.2f", sFrontier, sFree)
	}
	if sPro < 70.0 {
		t.Fatalf("non-cacheable deep reasoner was unfairly penalized: pro=%.2f", sPro)
	}
	if sCoder < 74.0 {
		t.Fatalf("open-weight coder team was unfairly penalized: coder=%.2f", sCoder)
	}

	// 显式免费且目录标记不支持缓存（default.cache_read=null）的模型必须进入非缓存分支，
	// 在 0 缓存命中时既不被按缓存预期扣减输入算力，也不会因达不到期望缓存率而丢掉 0.50 中性缓存分。
	sFreeCompare := snapshot()
	freeWorkload := reports.Metrics{
		TotalTokens: 120_000_000, InputTokens: 100_000_000, OutputTokens: 20_000_000,
		CacheReadTokens: 0, RequestCount: 2_000, SuccessCount: 2_000,
		TTFTSamples: 2_000, TTFTSumMS: 2_000 * 1500,
		LatencySamples: 2_000, LatencySumMS: 2_000 * 4500,
	}
	addModelRows(&sFreeCompare, 1, map[int64]reports.Metrics{freeNoCacheID: freeWorkload})
	addModelRows(&sFreeCompare, 2, map[int64]reports.Metrics{freeID: freeWorkload})
	bFree := buildWithModels(t, sFreeCompare, reg)[leaderboard.Overall]
	sFreeNoCache := parseScore(t, find(t, bFree, 1).Metric)
	sFreeCacheZero := parseScore(t, find(t, bFree, 2).Metric)
	if sFreeNoCache <= sFreeCacheZero+3.0 {
		t.Fatalf("explicitly free non-cacheable model did not receive non-cacheable branch credit: nonCache=%.2f cacheZero=%.2f", sFreeNoCache, sFreeCacheZero)
	}
}

func TestFCISNonStreamingMixedStreamingAndTelemetryStripper(t *testing.T) {
	s := snapshot()
	base := reports.Metrics{
		TotalTokens: 350_000_000, InputTokens: 240_000_000, OutputTokens: 110_000_000,
		CacheReadTokens: 20_000_000,
		RequestCount:    20_000, SuccessCount: 19_900,
	}
	// id=1: 纯非流式（stream:false，无 TTFT，有全部请求 E2E Latency）
	nonStream := base
	nonStream.LatencySamples = 20_000
	nonStream.LatencySumMS = 20_000 * 4000
	add(&s, 1, nonStream)

	// id=2: 混合流式（部分请求有 TTFT，全部请求有 Latency）
	mixed := base
	mixed.TTFTSamples = 12_935
	mixed.TTFTSumMS = 12_935 * 1800
	mixed.LatencySamples = 20_000
	mixed.LatencySumMS = 20_000 * 4000
	add(&s, 2, mixed)

	// id=3: 故意剥离耗时遥测（既无 TTFT 也无 Latency）
	add(&s, 3, base)

	// id=4: 诚实上报全请求但偏慢的流式节点（TTFT/Latency 均为同档 2 倍）
	slowHonest := base
	slowHonest.TTFTSamples = 20_000
	slowHonest.TTFTSumMS = 20_000 * 3600
	slowHonest.LatencySamples = 20_000
	slowHonest.LatencySumMS = 20_000 * 8000
	add(&s, 4, slowHonest)

	b := build(t, s)[leaderboard.Overall]
	sNonStream := parseScore(t, find(t, b, 1).Metric)
	sMixed := parseScore(t, find(t, b, 2).Metric)
	sStripper := parseScore(t, find(t, b, 3).Metric)
	sSlow := parseScore(t, find(t, b, 4).Metric)

	// 固定槽位隔离与保守部分覆盖门控下：
	// - 纯非流式（id=1）享有完整 E2E 延迟独立通道，显著高于剥离全部遥测（id=3）；
	// - 混合流式（id=2）额外拥有 65% TTFT 部分覆盖基础分，严格高于纯非流式（id=1）；
	// - 诚实全覆盖但偏慢的流式（id=4）严格高于剥离遥测（id=3）与仅部分覆盖的同档混合流式。
	if sNonStream <= sStripper+2.0 {
		t.Fatalf("non-streaming latency slot failed: nonStream=%.2f stripper=%.2f", sNonStream, sStripper)
	}
	if sMixed <= sNonStream+1.0 {
		t.Fatalf("mixed streaming should strictly lead non-streaming with additional TTFT telemetry: mixed=%.2f nonStream=%.2f", sMixed, sNonStream)
	}
	if sSlow <= sStripper {
		t.Fatalf("stripping telemetry beat honest slow reporting: slow=%.2f stripper=%.2f", sSlow, sStripper)
	}
}

func TestFCISBidirectionalCacheAntiGamingAndMissingInput(t *testing.T) {
	s := snapshot()
	// id=1/id=4/id=2 完全相同的长上下文 Agent 流量，缓存命中分别为 97% / 85% / 35%，总分须随缓存率全区间严格递增。
	makeAgent := func(cacheRead int64) reports.Metrics {
		return reports.Metrics{
			TotalTokens: 800_000_000, InputTokens: 790_000_000, OutputTokens: 10_000_000,
			CacheReadTokens: cacheRead, RequestCount: 5500, SuccessCount: 5450,
			TTFTSamples: 5450, TTFTSumMS: 5450 * 5000,
			LatencySamples: 5450, LatencySumMS: 5450 * 11000,
		}
	}
	add(&s, 1, makeAgent(766_300_000)) // 97%
	add(&s, 4, makeAgent(671_500_000)) // 85%
	add(&s, 2, makeAgent(276_500_000)) // 35%
	// id=3: 仅有未分类总 Token、缺失 InputTokens=0（不得凭空获得非缓存模型中性分）
	add(&s, 3, reports.Metrics{
		TotalTokens: 800_000_000, InputTokens: 0, OutputTokens: 0,
		RequestCount: 5500, SuccessCount: 5450,
		TTFTSamples: 5450, TTFTSumMS: 5450 * 5000,
		LatencySamples: 5450, LatencySumMS: 5450 * 11000,
	})

	b := build(t, s)[leaderboard.Overall]
	sGood := parseScore(t, find(t, b, 1).Metric)
	sMid := parseScore(t, find(t, b, 4).Metric)
	sBroken := parseScore(t, find(t, b, 2).Metric)
	if !(sGood > sMid+2.5 && sMid > sBroken+3.5) {
		t.Fatalf("score must increase strictly across 35%% -> 85%% -> 97%% cache hit: 97%%=%.2f 85%%=%.2f 35%%=%.2f", sGood, sMid, sBroken)
	}
	if find(t, b, 3).Details.CacheReadRate != nil {
		t.Fatalf("expected nil cache_read_rate when input=0")
	}
}

func TestFCISLongTailIIAWhaleWinsorizationAndSoloWeek(t *testing.T) {
	// 1. 验证单人周榜不再被 50% 中位分位腰斩。
	soloWeek := snapshot()
	soloWeek.Kind = periods.Week
	add(&soloWeek, 1, reports.Metrics{
		TotalTokens: 577_761_508, InputTokens: 569_000_000, OutputTokens: 8_761_508,
		CacheReadTokens: 536_000_000, RequestCount: 2706, SuccessCount: 2548,
		TTFTSamples: 2548, TTFTSumMS: 2548 * 6494.7,
		LatencySamples: 2548, LatencySumMS: 2548 * 13848.8,
	})
	soloScore := parseScore(t, build(t, soloWeek)[leaderboard.Overall][0].Metric)
	if soloScore < 65.0 {
		t.Fatalf("solo week score unexpectedly capped low: %.2f", soloScore)
	}

	// 2. 验证尾部涌入 500 个轻度普通用户后，核心头部排名与得分保持高度稳定，且 50 次请求幸运探针绝不会反超。
	base := snapshot()
	add(&base, 1, reports.Metrics{TotalTokens: 4_000_000_000, InputTokens: 3_950_000_000, OutputTokens: 50_000_000, CacheReadTokens: 3_830_000_000, RequestCount: 30_000, SuccessCount: 29_940, TTFTSamples: 29_940, TTFTSumMS: 29_940 * 4800, LatencySamples: 29_940, LatencySumMS: 29_940 * 9900})
	add(&base, 2, reports.Metrics{TotalTokens: 1_500_000_000, InputTokens: 1_475_000_000, OutputTokens: 25_000_000, CacheReadTokens: 1_400_000_000, RequestCount: 10_000, SuccessCount: 9_850, TTFTSamples: 9_850, TTFTSumMS: 9_850 * 6000, LatencySamples: 9_850, LatencySumMS: 9_850 * 14000})
	// id=3: 50 次请求、500k tokens、100% 成功、98% 缓存、180ms TTFT 的幸运小样本探针
	add(&base, 3, reports.Metrics{TotalTokens: 500_000, InputTokens: 490_000, OutputTokens: 10_000, CacheReadTokens: 480_200, RequestCount: 50, SuccessCount: 50, TTFTSamples: 50, TTFTSumMS: 50 * 180, LatencySamples: 50, LatencySumMS: 50 * 500})

	before := build(t, base)[leaderboard.Overall]
	s1Before := parseScore(t, find(t, before, 1).Metric)
	s2Before := parseScore(t, find(t, before, 2).Metric)
	s3Before := parseScore(t, find(t, before, 3).Metric)

	for id := int64(100); id < 600; id++ {
		add(&base, id, reports.Metrics{
			TotalTokens: 100_000 + id*100, InputTokens: 98_000 + id*100, OutputTokens: 2_000,
			CacheReadTokens: 60_000, RequestCount: 10, SuccessCount: 10,
			TTFTSamples: 10, TTFTSumMS: 10 * 2500, LatencySamples: 10, LatencySumMS: 10 * 5000,
		})
	}
	after := build(t, base)[leaderboard.Overall]
	s1After := parseScore(t, find(t, after, 1).Metric)
	s2After := parseScore(t, find(t, after, 2).Metric)

	if find(t, after, 1).Rank != 1 || find(t, after, 2).Rank != 2 {
		t.Fatalf("long-tail users disturbed top-2 ranking: rk1=%d rk2=%d", find(t, after, 1).Rank, find(t, after, 2).Rank)
	}
	if math.Abs(s1After-s1Before) > 1.5 || math.Abs(s2After-s2Before) > 1.5 {
		t.Fatalf("long-tail dilution shifted top scores: #1 %.2f->%.2f #2 %.2f->%.2f", s1Before, s1After, s2Before, s2After)
	}
	if s3Before > 5.0 {
		t.Fatalf("tiny 50-request probe scored too high: %.2f", s3Before)
	}

	// 3. 验证单巨鲸截尾（4 * W_(2)）：加入 100 倍超级巨鲸不应将 #2/#3 压塌。
	whale := snapshot()
	add(&whale, 1, reports.Metrics{TotalTokens: 400_000_000_000, InputTokens: 395_000_000_000, OutputTokens: 5_000_000_000, CacheReadTokens: 380_000_000_000, RequestCount: 2_000_000, SuccessCount: 1_998_000, TTFTSamples: 2_000_000, TTFTSumMS: 2_000_000 * 4800})
	add(&whale, 2, reports.Metrics{TotalTokens: 4_000_000_000, InputTokens: 3_950_000_000, OutputTokens: 50_000_000, CacheReadTokens: 3_830_000_000, RequestCount: 30_000, SuccessCount: 29_940, TTFTSamples: 30_000, TTFTSumMS: 30_000 * 4800})
	add(&whale, 3, reports.Metrics{TotalTokens: 2_000_000_000, InputTokens: 1_975_000_000, OutputTokens: 25_000_000, CacheReadTokens: 1_900_000_000, RequestCount: 15_000, SuccessCount: 14_950, TTFTSamples: 15_000, TTFTSumMS: 15_000 * 4800})
	whaleBoard := build(t, whale)[leaderboard.Overall]
	if s2 := parseScore(t, find(t, whaleBoard, 2).Metric); s2 < 75.0 {
		t.Fatalf("100x outlier whale crushed #2 score to %.2f", s2)
	}
}

func TestFCISReliabilityGuardrailAndResidualFallbackDeterminism(t *testing.T) {
	s := snapshot()
	// id=1: 故障重试风暴（2B tokens 但仅 35% 成功率），触发非补偿失稳护栏。
	add(&s, 1, reports.Metrics{
		TotalTokens: 2_000_000_000, InputTokens: 1_980_000_000, OutputTokens: 20_000_000,
		CacheReadTokens: 1_740_000_000, RequestCount: 50_000, SuccessCount: 17_500,
		TTFTSamples: 17_500, TTFTSumMS: 17_500 * 4500,
	})
	// id=2: 稳健中等规模用户（300M tokens，99.5% 成功率），附带部分按模型明细 + 部分已结单日未归属余量。
	s.Rows[2] = reports.Metrics{
		TotalTokens: 300_000_000, InputTokens: 294_000_000, OutputTokens: 6_000_000,
		CacheReadTokens: 276_000_000, RequestCount: 2500, SuccessCount: 2488,
		TTFTSamples: 2488, TTFTSumMS: 2488 * 5000,
	}
	s.ModelRows[2] = map[int64]reports.Metrics{
		1: {
			TotalTokens: 200_000_000, InputTokens: 196_000_000, OutputTokens: 4_000_000,
			CacheReadTokens: 184_000_000, RequestCount: 1500, SuccessCount: 1492,
			TTFTSamples: 1492, TTFTSumMS: 1492 * 5000,
		},
	}
	s.Profiles[2] = statistics.Profile{DisplayName: "stable-mid", AvatarID: 1}

	first := build(t, s)[leaderboard.Overall]
	sSpam := parseScore(t, find(t, first, 1).Metric)
	sStable := parseScore(t, find(t, first, 2).Metric)
	if sStable <= sSpam+20.0 {
		t.Fatalf("reliability guardrail failed to separate stable user from 35%% retry spammer: stable=%.2f spam=%.2f", sStable, sSpam)
	}
	// 连续多次构建必须完全确定，不受 map 遍历随机顺序影响。
	for range 10 {
		again := build(t, s)[leaderboard.Overall]
		for i := range first {
			if again[i].ClientID != first[i].ClientID || again[i].Metric != first[i].Metric {
				t.Fatalf("nondeterministic overall build: got %+v want %+v", again, first)
			}
		}
	}
}

func TestFCISAntiExploitUnclassifiedOmissionAndCacheCliff(t *testing.T) {
	reg := registerTestModels(t, `{
		"currency": "USD",
		"price_unit": "per_million_tokens",
		"models": [
			{"model_name": "model-coder", "alias": [], "prices": {"default": {"input": "1", "output": "5", "cache_read": "0.1", "cache_write": "1.25"}}},
			{"model_name": "model-frontier", "alias": [], "prices": {"default": {"input": "5", "output": "25", "cache_read": "0.5", "cache_write": "6.25"}}},
			{"model_name": "model-nocache", "alias": [], "prices": {"default": {"input": "30", "output": "180", "cache_read": null, "cache_write": null}}}
		]
	}`)
	proID := mustModelID(t, reg, "model-nocache")
	frontierID := mustModelID(t, reg, "model-frontier")
	coderID := mustModelID(t, reg, "model-coder")

	// M1: 省略 input_tokens（转为未分类余量）绝不能比诚实分类上报获得更高分数。
	s1 := snapshot()
	addModelRows(&s1, 1, map[int64]reports.Metrics{
		frontierID: {
			TotalTokens: 4_000_000_000, InputTokens: 4_000_000_000, OutputTokens: 0,
			CacheReadTokens: 3_600_000_000, RequestCount: 30_000, SuccessCount: 29_940,
			TTFTSamples: 29_940, TTFTSumMS: 29_940 * 3000,
			LatencySamples: 29_940, LatencySumMS: 29_940 * 6000,
		},
	})
	addModelRows(&s1, 2, map[int64]reports.Metrics{
		frontierID: {
			TotalTokens: 4_000_000_000, InputTokens: 0, OutputTokens: 0,
			RequestCount: 30_000, SuccessCount: 29_940,
			TTFTSamples: 29_940, TTFTSumMS: 29_940 * 3000,
			LatencySamples: 29_940, LatencySumMS: 29_940 * 6000,
		},
	})
	b1 := buildWithModels(t, s1, reg)[leaderboard.Overall]
	honest := parseScore(t, find(t, b1, 1).Metric)
	omitted := parseScore(t, find(t, b1, 2).Metric)
	if omitted >= honest {
		t.Fatalf("omitting input_tokens boosted or matched honest classified report: omitted=%.2f honest=%.2f", omitted, honest)
	}

	// M1b: 双模型中仅省略低缓存率模型行的 input_tokens（保留高缓存率行）绝不能抬高缓存分与总分。
	evalPartialOmit := func(omitLowCacheRow bool) float64 {
		s := snapshot()
		highRow := reports.Metrics{
			TotalTokens: 1_000_000_000, InputTokens: 1_000_000_000, OutputTokens: 0,
			CacheReadTokens: 1_000_000_000, RequestCount: 10_000, SuccessCount: 10_000,
			TTFTSamples: 10_000, TTFTSumMS: 10_000 * 2000,
			LatencySamples: 10_000, LatencySumMS: 10_000 * 5000,
		}
		lowRow := reports.Metrics{
			TotalTokens: 1_000_000_000, InputTokens: 1_000_000_000, OutputTokens: 0,
			CacheReadTokens: 0, RequestCount: 10_000, SuccessCount: 10_000,
			TTFTSamples: 10_000, TTFTSumMS: 10_000 * 2000,
			LatencySamples: 10_000, LatencySumMS: 10_000 * 5000,
		}
		if omitLowCacheRow {
			lowRow.InputTokens = 0
		}
		addModelRows(&s, 1, map[int64]reports.Metrics{frontierID: highRow, coderID: lowRow})
		return parseScore(t, buildWithModels(t, s, reg)[leaderboard.Overall][0].Metric)
	}
	fullTwoRow := evalPartialOmit(false)
	omitOneRow := evalPartialOmit(true)
	if omitOneRow > fullTwoRow {
		t.Fatalf("omitting input_tokens on low-cache row increased score: full=%.2f omitted=%.2f", fullTwoRow, omitOneRow)
	}

	// M4: 目录标记 cache_read=null 的模型，cache_read 从 0 -> 1 -> 10M 必须单调非降，不允许悬崖跌落。
	var prev float64
	for idx, cr := range []int64{0, 1, 10_000_000, 100_000_000} {
		s := snapshot()
		addModelRows(&s, 1, map[int64]reports.Metrics{
			proID: {
				TotalTokens: 240_000_000, InputTokens: 200_000_000, OutputTokens: 40_000_000,
				CacheReadTokens: cr, RequestCount: 2000, SuccessCount: 1990,
				TTFTSamples: 1990, TTFTSumMS: 1990 * 4000,
				LatencySamples: 1990, LatencySumMS: 1990 * 10000,
			},
		})
		score := parseScore(t, buildWithModels(t, s, reg)[leaderboard.Overall][0].Metric)
		if idx > 0 && score < prev {
			t.Fatalf("non-cacheable model cache_read monotonicity violated at cr=%d: %.2f < %.2f", cr, score, prev)
		}
		prev = score
	}
}

func TestFCISAntiExploitLOOSpeedSelfInflationAndSelectiveTelemetry(t *testing.T) {
	reg := registerTestModels(t, `{
		"currency": "USD",
		"price_unit": "per_million_tokens",
		"models": [
			{"model_name": "model-coder", "alias": [], "prices": {"default": {"input": "1", "output": "5", "cache_read": "0.1", "cache_write": "1.25"}}},
			{"model_name": "model-frontier", "alias": [], "prices": {"default": {"input": "5", "output": "25", "cache_read": "0.5", "cache_write": "6.25"}}}
		]
	}`)
	frontierID := mustModelID(t, reg, "model-frontier")
	coderID := mustModelID(t, reg, "model-coder")

	// M2: 留一（LOO）基准隔离 —— 在独占/主导模型上故意拉慢响应，绝不能使自身总分上升。
	makeSelfSlow := func(frontierTTFT float64) float64 {
		s := snapshot()
		addModelRows(&s, 1, map[int64]reports.Metrics{
			frontierID: {
				TotalTokens: 1_000_000_000, InputTokens: 980_000_000, OutputTokens: 20_000_000,
				CacheReadTokens: 900_000_000, RequestCount: 10_000, SuccessCount: 9950,
				TTFTSamples: 10_000, TTFTSumMS: 10_000 * frontierTTFT,
				LatencySamples: 10_000, LatencySumMS: 10_000 * (frontierTTFT + 4000),
			},
			coderID: {
				TotalTokens: 500_000_000, InputTokens: 480_000_000, OutputTokens: 20_000_000,
				CacheReadTokens: 420_000_000, RequestCount: 10_000, SuccessCount: 9950,
				TTFTSamples: 10_000, TTFTSumMS: 10_000 * 2000,
				LatencySamples: 10_000, LatencySumMS: 10_000 * 6000,
			},
		})
		// 同行只在 coder 上出现，让 id=1 独占 frontier 模型。
		addModelRows(&s, 2, map[int64]reports.Metrics{
			coderID: {
				TotalTokens: 1_000_000_000, InputTokens: 960_000_000, OutputTokens: 40_000_000,
				CacheReadTokens: 860_000_000, RequestCount: 10_000, SuccessCount: 9950,
				TTFTSamples: 10_000, TTFTSumMS: 10_000 * 2000,
				LatencySamples: 10_000, LatencySumMS: 10_000 * 6000,
			},
		})
		return parseScore(t, find(t, buildWithModels(t, s, reg)[leaderboard.Overall], 1).Metric)
	}
	fastOwn := makeSelfSlow(2000)
	slowOwn := makeSelfSlow(20000)
	if slowOwn >= fastOwn {
		t.Fatalf("slowing own exclusive model did not decrease own score: fast=%.2f slow=%.2f", fastOwn, slowOwn)
	}

	// M3: 选择性隐藏 TTFT 或隐藏 E2E 延迟绝不能带来分数增益（物理关系 E2E >= TTFT）。
	peer := reports.Metrics{
		TotalTokens: 1_000_000_000, InputTokens: 980_000_000, OutputTokens: 20_000_000,
		CacheReadTokens: 880_000_000, RequestCount: 10_000, SuccessCount: 9950,
		TTFTSamples: 10_000, TTFTSumMS: 10_000 * 2000,
		LatencySamples: 10_000, LatencySumMS: 10_000 * 6000,
	}
	evalTelemetry := func(ttftSamples int64, ttftAvg float64, latSamples int64, latAvg float64) float64 {
		s := snapshot()
		add(&s, 1, peer)
		add(&s, 2, peer)
		add(&s, 3, reports.Metrics{
			TotalTokens: 1_000_000_000, InputTokens: 980_000_000, OutputTokens: 20_000_000,
			CacheReadTokens: 880_000_000, RequestCount: 10_000, SuccessCount: 9950,
			TTFTSamples: ttftSamples, TTFTSumMS: float64(ttftSamples) * ttftAvg,
			LatencySamples: latSamples, LatencySumMS: float64(latSamples) * latAvg,
		})
		return parseScore(t, find(t, build(t, s)[leaderboard.Overall], 3).Metric)
	}
	// 场景 A: TTFT 较慢 (8000ms)，E2E 正常偏慢 (9000ms >= 8000ms) -> 删 TTFT 不得涨分。
	fullSlowTTFT := evalTelemetry(10_000, 8000, 10_000, 9000)
	dropSlowTTFT := evalTelemetry(0, 0, 10_000, 9000)
	if dropSlowTTFT >= fullSlowTTFT {
		t.Fatalf("dropping slow TTFT did not decrease score: full=%.2f dropped=%.2f", fullSlowTTFT, dropSlowTTFT)
	}
	// 场景 B: TTFT 很快 (1000ms)，E2E 极慢 (60000ms) -> 删 E2E 不得涨分。
	fullSlowLat := evalTelemetry(10_000, 1000, 10_000, 60000)
	dropSlowLat := evalTelemetry(10_000, 1000, 0, 0)
	if dropSlowLat >= fullSlowLat {
		t.Fatalf("dropping slow latency did not decrease score: full=%.2f dropped=%.2f", fullSlowLat, dropSlowLat)
	}

	// 场景 B2: 跨模型不相交覆盖（模型 A 仅报慢 TTFT，模型 B 仅报快 E2E 延迟）——
	// 逐模型分配非流式补差后，删除模型 A 的慢 TTFT 绝不能通过“解锁模型 B 补差”提高总分。
	evalDisjoint := func(includeSlowA bool) float64 {
		s := snapshot()
		addModelRows(&s, 1, map[int64]reports.Metrics{
			frontierID: {
				TotalTokens: 1_000_000_000, InputTokens: 980_000_000, OutputTokens: 20_000_000,
				CacheReadTokens: 880_000_000, RequestCount: 10_000, SuccessCount: 9950,
				TTFTSamples: 10_000, TTFTSumMS: 10_000 * 2000,
				LatencySamples: 10_000, LatencySumMS: 10_000 * 6000,
			},
			coderID: {
				TotalTokens: 1_000_000_000, InputTokens: 980_000_000, OutputTokens: 20_000_000,
				CacheReadTokens: 880_000_000, RequestCount: 10_000, SuccessCount: 9950,
				TTFTSamples: 10_000, TTFTSumMS: 10_000 * 2000,
				LatencySamples: 10_000, LatencySumMS: 10_000 * 6000,
			},
		})
		rowA := reports.Metrics{
			TotalTokens: 1_000_000_000, InputTokens: 980_000_000, OutputTokens: 20_000_000,
			CacheReadTokens: 880_000_000, RequestCount: 10_000, SuccessCount: 9950,
		}
		if includeSlowA {
			rowA.TTFTSamples = 10_000
			rowA.TTFTSumMS = 10_000 * 20000
		}
		rowB := reports.Metrics{
			TotalTokens: 1_000_000_000, InputTokens: 980_000_000, OutputTokens: 20_000_000,
			CacheReadTokens: 880_000_000, RequestCount: 10_000, SuccessCount: 9950,
			LatencySamples: 10_000, LatencySumMS: 10_000 * 1500,
		}
		addModelRows(&s, 2, map[int64]reports.Metrics{frontierID: rowA, coderID: rowB})
		return parseScore(t, find(t, buildWithModels(t, s, reg)[leaderboard.Overall], 2).Metric)
	}
	disjointWithA := evalDisjoint(true)
	disjointDropA := evalDisjoint(false)
	if disjointDropA >= disjointWithA {
		t.Fatalf("dropping slow TTFT on model A unlocked fallback on model B or failed to drop score: withA=%.2f dropA=%.2f", disjointWithA, disjointDropA)
	}

	// 场景 B3: 单模型混合“10 次慢流式 (TTFT 5000ms, E2E 5100ms) + 90 次快非流式 (E2E 100ms)”
	// 删除这 10 次慢 TTFT 绝不能用聚合 E2E 均值 600ms 去套取全部 100 次的 TTFT 槽分。
	evalMixedMean := func(includeStreamTTFT bool) float64 {
		s := snapshot()
		m := reports.Metrics{
			TotalTokens: 1_000_000_000, InputTokens: 980_000_000, OutputTokens: 20_000_000,
			CacheReadTokens: 880_000_000, RequestCount: 100, SuccessCount: 100,
			LatencySamples: 100, LatencySumMS: 10*5100 + 90*100, // mean = 600ms
		}
		if includeStreamTTFT {
			m.TTFTSamples = 10
			m.TTFTSumMS = 10 * 5000
		}
		add(&s, 1, m)
		return parseScore(t, build(t, s)[leaderboard.Overall][0].Metric)
	}
	mixedWithTTFT := evalMixedMean(true)
	mixedDropTTFT := evalMixedMean(false)
	if mixedDropTTFT > mixedWithTTFT {
		t.Fatalf("omitting slow TTFT in mixed stream/non-stream row increased score via E2E proxy: with=%.2f dropped=%.2f", mixedWithTTFT, mixedDropTTFT)
	}

	// 场景 B4: 双模型（均 100 成功请求，模型 A E2E=100ms、模型 B E2E=60000ms）删除慢模型 B 的 E2E 样本绝不能提分。
	evalTwoModelDropLat := func(includeSlowB bool) float64 {
		s := snapshot()
		rowA := reports.Metrics{
			TotalTokens: 1_000_000, OutputTokens: 1_000_000,
			RequestCount: 100, SuccessCount: 100,
			LatencySamples: 100, LatencySumMS: 100 * 100,
		}
		rowB := reports.Metrics{
			TotalTokens: 1_000_000, OutputTokens: 1_000_000,
			RequestCount: 100, SuccessCount: 100,
		}
		if includeSlowB {
			rowB.LatencySamples = 100
			rowB.LatencySumMS = 100 * 60_000
		}
		addModelRows(&s, 1, map[int64]reports.Metrics{frontierID: rowA, coderID: rowB})
		return parseScore(t, buildWithModels(t, s, reg)[leaderboard.Overall][0].Metric)
	}
	twoModelWithSlowLat := evalTwoModelDropLat(true)
	twoModelDropSlowLat := evalTwoModelDropLat(false)
	if twoModelDropSlowLat > twoModelWithSlowLat {
		t.Fatalf("dropping slow model E2E samples increased overall score: withSlow=%.2f dropSlow=%.2f", twoModelWithSlowLat, twoModelDropSlowLat)
	}

	// 场景 B5: 同一通道内部分删掉极慢离群样本（1000 次成功中删掉 100 次 60000ms 慢样本或 100 次中删掉 1 次 1000000ms）
	// 必须严格不增分（无论删除多少慢样本、耗时多大），同时保持 TTFT 与 E2E 延迟独立。
	evalPartialDrop := func(totalReq, fastCount int64, fastMS, slowMS float64, dropSlow bool) float64 {
		s := snapshot()
		m := reports.Metrics{
			TotalTokens: 8_000_000, OutputTokens: 8_000_000,
			RequestCount: totalReq, SuccessCount: totalReq,
		}
		if dropSlow {
			m.TTFTSamples = fastCount
			m.TTFTSumMS = float64(fastCount) * fastMS
		} else {
			m.TTFTSamples = totalReq
			m.TTFTSumMS = float64(fastCount)*fastMS + float64(totalReq-fastCount)*slowMS
		}
		add(&s, 1, m)
		return parseScore(t, build(t, s)[leaderboard.Overall][0].Metric)
	}
	if full, dropped := evalPartialDrop(1000, 900, 100, 60_000, false), evalPartialDrop(1000, 900, 100, 60_000, true); dropped > full {
		t.Fatalf("omitting 100 slow TTFT samples out of 1000 raised score: full=%.2f dropped=%.2f", full, dropped)
	}
	if full, dropped := evalPartialDrop(100, 99, 1000, 1_000_000, false), evalPartialDrop(100, 99, 1000, 1_000_000, true); dropped > full {
		t.Fatalf("omitting 1 extreme slow TTFT sample out of 100 raised score: full=%.2f dropped=%.2f", full, dropped)
	}

	// 场景 B5b: 当上报包含失败请求耗时（samples > success_count 且 <= request_count）时，
	// 删掉慢样本使 samples 退回到 succCount（或介于 succCount 与 reqCount 之间）也绝不能提高得分（覆盖 TTFT 与 E2E 双通道，含单独与同行场景）。
	evalWithFailedTimings := func(withPeers, useLat bool, samples int64, sumMS float64) float64 {
		s := snapshot()
		m := reports.Metrics{
			TotalTokens: 8_000_000, OutputTokens: 8_000_000,
			RequestCount: 100, SuccessCount: 90,
		}
		if useLat {
			m.LatencySamples = samples
			m.LatencySumMS = sumMS
		} else {
			m.TTFTSamples = samples
			m.TTFTSumMS = sumMS
		}
		if withPeers {
			add(&s, 1, peer)
			add(&s, 2, peer)
			add(&s, 3, m)
			return parseScore(t, find(t, build(t, s)[leaderboard.Overall], 3).Metric)
		}
		add(&s, 1, m)
		return parseScore(t, build(t, s)[leaderboard.Overall][0].Metric)
	}
	for _, withPeers := range []bool{false, true} {
		for _, useLat := range []bool{false, true} {
			fullAll := evalWithFailedTimings(withPeers, useLat, 100, 90*100+10*1_000_000)
			fullOneSlow := evalWithFailedTimings(withPeers, useLat, 100, 99*100+1*1_000_000)
			drop99Fast := evalWithFailedTimings(withPeers, useLat, 99, 99*100)
			dropTo99 := evalWithFailedTimings(withPeers, useLat, 99, 90*100+9*1_000_000)
			dropToSucc := evalWithFailedTimings(withPeers, useLat, 90, 90*100)
			dropToHalf := evalWithFailedTimings(withPeers, useLat, 50, 50*100)
			if drop99Fast >= fullOneSlow || dropTo99 >= fullAll || dropToSucc >= fullAll || dropToHalf >= dropToSucc {
				t.Fatalf("dropping slow failed-request timings raised score (peers=%v lat=%v): full100=%.2f full1Slow=%.2f drop99Fast=%.2f drop99=%.2f drop90=%.2f drop50=%.2f",
					withPeers, useLat, fullAll, fullOneSlow, drop99Fast, dropTo99, dropToSucc, dropToHalf)
			}
		}
	}

	// 场景 B6: 档位锚点与被评估席位自身模型集合解耦 —— 独占 9999 次低档位(0.35) + 1 次中档位(1.0)，
	// 删除那 1 次中档位定时样本绝不能靠降低全局档位锚点反超总分。
	tierSelfReg := registerTestModels(t, `{
		"currency": "USD",
		"price_unit": "per_million_tokens",
		"models": [
			{"model_name": "free-flash", "alias": [], "prices": {"default": {"input": "0", "output": "0", "cache_read": "0", "cache_write": null}}},
			{"model_name": "mid-coder", "alias": [], "prices": {"default": {"input": "1", "output": "5", "cache_read": "0.1", "cache_write": null}}}
		]
	}`)
	freeTID := mustModelID(t, tierSelfReg, "free-flash")
	midTID := mustModelID(t, tierSelfReg, "mid-coder")
	evalAnchorDrop := func(includeMidTiming bool) float64 {
		s := snapshot()
		midRow := reports.Metrics{
			TotalTokens: 100_000, InputTokens: 90_000, OutputTokens: 10_000,
			RequestCount: 1, SuccessCount: 1,
		}
		if includeMidTiming {
			midRow.TTFTSamples = 1
			midRow.TTFTSumMS = 1500
		}
		addModelRows(&s, 1, map[int64]reports.Metrics{
			freeTID: {
				TotalTokens: 1_000_000_000, InputTokens: 950_000_000, OutputTokens: 50_000_000,
				CacheReadTokens: 850_000_000, RequestCount: 9999, SuccessCount: 9999,
				TTFTSamples: 9999, TTFTSumMS: 9999 * 1500,
			},
			midTID: midRow,
		})
		return parseScore(t, buildWithModels(t, s, tierSelfReg)[leaderboard.Overall][0].Metric)
	}
	if withMid, dropMid := evalAnchorDrop(true), evalAnchorDrop(false); dropMid > withMid {
		t.Fatalf("removing 1 mid-tier timing sample increased solo score via anchor shift: with=%.2f dropped=%.2f", withMid, dropMid)
	}

	// M3b: 隔离验证 50% 成功率席位（把全部请求都附上耗时样本）确实受 succRatio 覆盖上限压制：
	// 对比同一 50% 成功席位在“满报 10000 次耗时样本”与“无耗时样本”之间的响应增量，必须不超过 50% 覆盖对应的最大增量上界。
	sCovWith := snapshot()
	add(&sCovWith, 1, peer)
	add(&sCovWith, 2, reports.Metrics{
		TotalTokens: 1_000_000_000, InputTokens: 980_000_000, OutputTokens: 20_000_000,
		CacheReadTokens: 880_000_000, RequestCount: 10_000, SuccessCount: 5_000,
		TTFTSamples: 10_000, TTFTSumMS: 10_000 * 100,
		LatencySamples: 10_000, LatencySumMS: 10_000 * 200,
	})
	sCovWithout := snapshot()
	add(&sCovWithout, 1, peer)
	add(&sCovWithout, 2, reports.Metrics{
		TotalTokens: 1_000_000_000, InputTokens: 980_000_000, OutputTokens: 20_000_000,
		CacheReadTokens: 880_000_000, RequestCount: 10_000, SuccessCount: 5_000,
	})
	score50WithTiming := parseScore(t, find(t, build(t, sCovWith)[leaderboard.Overall], 2).Metric)
	score50NoTiming := parseScore(t, find(t, build(t, sCovWithout)[leaderboard.Overall], 2).Metric)
	timingGain := score50WithTiming - score50NoTiming
	// 50% 成功率席位 Wilson 下界约 0.49，guardrail ≈ (0.49/0.65)^0.85 ≈ 0.786；
	// 正常受 succRatio=0.50 封顶时最大响应增量为 18 * 0.786 * 0.50 ≈ 7.07（若去掉 succRatio 封顶则暴涨至 ~13.0）。
	if timingGain <= 0 || timingGain > 7.5 {
		t.Fatalf("50%%-success seat timing gain was not capped by succRatio: with=%.2f without=%.2f gain=%.2f", score50WithTiming, score50NoTiming, timingGain)
	}
}

func TestFCISZeroSuccessPoisoningAndInconsistentModelRowsFallback(t *testing.T) {
	// M5: 大量 0 成功高 token 席位不能抬高 W_ref 或压低诚实席位的分数。
	honest := reports.Metrics{
		TotalTokens: 500_000_000, InputTokens: 480_000_000, OutputTokens: 20_000_000,
		CacheReadTokens: 400_000_000, RequestCount: 5_000, SuccessCount: 4_990,
		TTFTSamples: 4_990, TTFTSumMS: 4_990 * 2500,
		LatencySamples: 4_990, LatencySumMS: 4_990 * 7000,
	}
	clean := snapshot()
	add(&clean, 1, honest)
	cleanScore := parseScore(t, build(t, clean)[leaderboard.Overall][0].Metric)

	poisoned := snapshot()
	add(&poisoned, 1, honest)
	// 加入两个零成功超级巨鲸和失稳重试风暴席位。
	for id := int64(2); id <= 4; id++ {
		add(&poisoned, id, reports.Metrics{
			TotalTokens: 500_000_000_000, InputTokens: 0, OutputTokens: 500_000_000_000,
			RequestCount: 100_000, SuccessCount: 0,
			TTFTSamples: 100_000, TTFTSumMS: 100_000 * 10,
			LatencySamples: 100_000, LatencySumMS: 100_000 * 20,
		})
	}
	poisonedScore := parseScore(t, find(t, build(t, poisoned)[leaderboard.Overall], 1).Metric)
	if math.Abs(poisonedScore-cleanScore) > 0.01 {
		t.Fatalf("zero-success poison seats shifted honest seat score: clean=%.2f poisoned=%.2f", cleanScore, poisonedScore)
	}

	// M5b: 零成功席位在另一档位模型（如免费 0.35 档）上报大量 Token 时，不得改变 tauAnchor 或健康席位得分。
	tierReg := registerTestModels(t, `{
		"currency": "USD",
		"price_unit": "per_million_tokens",
		"models": [
			{"model_name": "free-flash", "alias": [], "prices": {"default": {"input": "0", "output": "0", "cache_read": "0", "cache_write": null}}},
			{"model_name": "mid-coder", "alias": [], "prices": {"default": {"input": "1", "output": "5", "cache_read": "0.1", "cache_write": null}}}
		]
	}`)
	freeModelID := mustModelID(t, tierReg, "free-flash")
	midModelID := mustModelID(t, tierReg, "mid-coder")
	soloMid := snapshot()
	addModelRows(&soloMid, 1, map[int64]reports.Metrics{midModelID: honest})
	soloMidScore := parseScore(t, buildWithModels(t, soloMid, tierReg)[leaderboard.Overall][0].Metric)
	withZeroTier := snapshot()
	addModelRows(&withZeroTier, 1, map[int64]reports.Metrics{midModelID: honest})
	addModelRows(&withZeroTier, 2, map[int64]reports.Metrics{
		freeModelID: {TotalTokens: 1_000_000_000, InputTokens: 1_000_000_000, RequestCount: 1000, SuccessCount: 0},
	})
	withZeroTierScore := parseScore(t, find(t, buildWithModels(t, withZeroTier, tierReg)[leaderboard.Overall], 1).Metric)
	if withZeroTierScore != soloMidScore {
		t.Fatalf("zero-success seat on different model tier shifted tauAnchor/score: solo=%.2f withZero=%.2f", soloMidScore, withZeroTierScore)
	}

	// 大池留一稳定性回归：跨越 256 席位边界且存在极端 100,000ms 大权重席位时，255 同行与 256 同行表现必须连续且保留有效同行投票。
	runLargePool := func(peerCount int) float64 {
		s := snapshot()
		add(&s, 1, reports.Metrics{
			TotalTokens: 500_000_000, InputTokens: 480_000_000, OutputTokens: 20_000_000,
			CacheReadTokens: 400_000_000, RequestCount: 500, SuccessCount: 500,
			TTFTSamples: 500, TTFTSumMS: 500 * 100_000,
		})
		for id := int64(2); id <= int64(peerCount+1); id++ {
			add(&s, id, reports.Metrics{
				TotalTokens: 20_000_000, InputTokens: 19_000_000, OutputTokens: 1_000_000,
				CacheReadTokens: 15_000_000, RequestCount: 30, SuccessCount: 30,
				TTFTSamples: 1, TTFTSumMS: 100,
			})
		}
		return parseScore(t, find(t, build(t, s)[leaderboard.Overall], 1).Metric)
	}
	score255 := runLargePool(255)
	score256 := runLargePool(256)
	if math.Abs(score256-score255) > 0.10 {
		t.Fatalf("large-pool LOO discontinuity across 256-seat boundary: peers255=%.2f peers256=%.2f", score255, score256)
	}

	// Minor 1 & 2: 分别独立验证“单行超总计不守恒”和“单行均合规但多行累加 int64 溢出”两种回退路径。
	ref := snapshot()
	add(&ref, 1, honest)
	refScore := parseScore(t, build(t, ref)[leaderboard.Overall][0].Metric)

	nonConserving := snapshot()
	add(&nonConserving, 1, honest)
	nonConserving.ModelRows[1] = map[int64]reports.Metrics{
		1: {TotalTokens: honest.TotalTokens + 1, InputTokens: honest.InputTokens, OutputTokens: honest.OutputTokens, RequestCount: honest.RequestCount, SuccessCount: honest.SuccessCount},
	}
	if got := parseScore(t, build(t, nonConserving)[leaderboard.Overall][0].Metric); got != refScore {
		t.Fatalf("nonconserving ModelRows did not fall back to total row: got=%.2f want=%.2f", got, refScore)
	}

	overflowTotal := reports.Metrics{
		TotalTokens: math.MaxInt64, InputTokens: math.MaxInt64 - 10, OutputTokens: 10,
		CacheReadTokens: 0, RequestCount: 200, SuccessCount: 200,
		TTFTSamples: 200, TTFTSumMS: 200 * 2500,
	}
	refOverflow := snapshot()
	add(&refOverflow, 1, overflowTotal)
	refOverflowScore := parseScore(t, build(t, refOverflow)[leaderboard.Overall][0].Metric)

	overflowSum := snapshot()
	add(&overflowSum, 1, overflowTotal)
	halfPlus := int64(math.MaxInt64/2) + 10
	overflowSum.ModelRows[1] = map[int64]reports.Metrics{
		1: {TotalTokens: halfPlus, InputTokens: halfPlus - 5, OutputTokens: 5, RequestCount: 100, SuccessCount: 100},
		2: {TotalTokens: halfPlus, InputTokens: halfPlus - 5, OutputTokens: 5, RequestCount: 100, SuccessCount: 100},
	}
	if got := parseScore(t, build(t, overflowSum)[leaderboard.Overall][0].Metric); got != refOverflowScore {
		t.Fatalf("overflowing ModelRows sum did not fall back to total row: got=%.2f want=%.2f", got, refOverflowScore)
	}

	// Minor 2: 极大极小混合权重样本下 LOO 留一与加权均值不得溢出为 NaN/Inf 或丢弃较小有效样本。
	extreme := snapshot()
	add(&extreme, 1, reports.Metrics{
		TotalTokens: 200_000_000, InputTokens: 190_000_000, OutputTokens: 10_000_000,
		RequestCount: 200, SuccessCount: 200,
		TTFTSamples: 200, TTFTSumMS: math.MaxFloat64 / 4,
	})
	add(&extreme, 2, reports.Metrics{
		TotalTokens: 200_000_000, InputTokens: 190_000_000, OutputTokens: 10_000_000,
		RequestCount: 200, SuccessCount: 200,
		TTFTSamples: 200, TTFTSumMS: 200 * 1500,
	})
	for _, e := range build(t, extreme)[leaderboard.Overall] {
		sc := parseScore(t, e.Metric)
		if math.IsNaN(sc) || math.IsInf(sc, 0) || sc < 0 || sc > 100 {
			t.Fatalf("invalid score under extreme float baseline: %+v", e)
		}
	}
}
