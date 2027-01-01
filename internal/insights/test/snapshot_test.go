package test

import (
	"context"
	"errors"
	"testing"
	"time"

	"cpa-usage-ranking/internal/insights"
	"cpa-usage-ranking/internal/models"
	"cpa-usage-ranking/internal/reports"
)

const sampleCatalogJSON = `{
	"currency": "USD",
	"price_unit": "per_million_tokens",
	"models": [
		{"model_name": "model-alpha", "alias": ["model-alpha-latest"], "prices": {"default": {"input": "5", "output": "25", "cache_read": "0.5", "cache_write": "6.25"}}},
		{"model_name": "model-nocache", "alias": ["model-nocache-dated"], "prices": {"default": {"input": "30", "output": "180", "cache_read": null, "cache_write": null}}},
		{"model_name": "model-unpriced", "alias": [], "prices": {"default": {"input": null, "output": null, "cache_read": null, "cache_write": null}}}
	]
}`

func TestReadSnapshotSkipsResidualDailyStatsAndTracksFinalAndFirstSeen(t *testing.T) {
	ctx := context.Background()
	// today = 2026-12-05, closed_before_day = 2026-12-04（04 与 05 处于可写窗口，03 及之前已封窗）。
	// 371 天快照窗口为 [2025-11-30 .. 2026-12-05]；since_day 设在 2024-01-01，
	// 以验证 first_seen 可读取 371 天窗口之外的历史 model_daily_stats。
	db := openInsightsDB(t, "2024-01-01", "2026-12-04")
	reg := registerCatalog(t, db, sampleCatalogJSON)
	alphaID, _ := reg.CanonicalID("model-alpha")
	proID, _ := reg.CanonicalID("model-nocache")

	insertSeat(t, db, 1, 1001)
	insertSeat(t, db, 2, 1002)

	// 1. 超过 371 天前的历史汇总日（含窗口外紧邻日 2025-11-29）：不进入 371 天日数据，但应贡献 first_seen；
	//    窗口起点当天（2025-11-30，today - 370）必须加载。
	insertSummarizedDay(t, db, "2024-02-15", map[int64]reports.Metrics{
		alphaID: {TotalTokens: 1000, InputTokens: 600, OutputTokens: 400, RequestCount: 2, SuccessCount: 2},
	})
	insertSummarizedDay(t, db, "2025-11-29", map[int64]reports.Metrics{
		alphaID: {TotalTokens: 1111, InputTokens: 600, OutputTokens: 511, RequestCount: 1, SuccessCount: 1},
	})
	insertSummarizedDay(t, db, "2025-11-30", map[int64]reports.Metrics{
		alphaID: {TotalTokens: 2222, InputTokens: 1200, OutputTokens: 1022, RequestCount: 2, SuccessCount: 2},
	})

	// 2. 已汇总且仍残留 daily_stats 的封窗日（2026-12-02）：必须跳过残留明细，不重复计数，且 final=true。
	insertSummarizedDay(t, db, "2026-12-02", map[int64]reports.Metrics{
		alphaID: {TotalTokens: 5000, InputTokens: 3000, OutputTokens: 2000, RequestCount: 10, SuccessCount: 10, TTFTSumMS: 100, TTFTSamples: 10, LatencySumMS: 500, LatencySamples: 10},
	})
	insertUnsummarizedSeatDay(t, db, "2026-12-02", 1, map[int64]reports.Metrics{
		alphaID: {TotalTokens: 999999, InputTokens: 999999, RequestCount: 99, SuccessCount: 99},
	})

	// 3. 已封窗但尚未汇总的日期（2026-12-03）：从 daily_stats 聚合，但 final 必须仍为 false。
	insertUnsummarizedSeatDay(t, db, "2026-12-03", 1, map[int64]reports.Metrics{
		alphaID: {TotalTokens: 2000, InputTokens: 1200, OutputTokens: 800, RequestCount: 4, SuccessCount: 4},
	})
	insertUnsummarizedSeatDay(t, db, "2026-12-03", 2, map[int64]reports.Metrics{
		alphaID: {TotalTokens: 3000, InputTokens: 1800, OutputTokens: 1200, RequestCount: 6, SuccessCount: 5},
	})

	// 4. 昨天（2026-12-04）与今天（2026-12-05）：未封窗，从 daily_stats 聚合。
	insertUnsummarizedSeatDay(t, db, "2026-12-04", 1, map[int64]reports.Metrics{
		proID: {TotalTokens: 4000, InputTokens: 3000, OutputTokens: 1000, RequestCount: 5, SuccessCount: 5},
	})
	insertUnsummarizedSeatDay(t, db, "2026-12-05", 1, map[int64]reports.Metrics{
		alphaID: {TotalTokens: 1500, InputTokens: 1000, OutputTokens: 500, RequestCount: 3, SuccessCount: 3},
	})

	// 5. 已封窗空日（2026-12-01）：仅有空 daily_reports（无 daily_stats）且无 model_daily_stats，应按零用量定型（final=true）。
	if _, err := db.Writer.Exec(`INSERT INTO daily_reports(day,client_id,received_at_ms) VALUES('2026-12-01',1,0)`); err != nil {
		t.Fatal(err)
	}

	snap, err := insights.ReadSnapshot(ctx, db.Reader, reg, utcTime("2026-12-05T08:30:00Z"))
	if err != nil {
		t.Fatal(err)
	}

	// 超过 371 天的 2024-02-15 与 2025-11-29 不应装入 Days 内存表，窗口首日 2025-11-30 必须加载，且 first_seen 记录 2024-02-15。
	if _, exists := snap.Days["2024-02-15"]; exists {
		t.Fatal("day older than 371-day window should not be loaded into Snapshot.Days")
	}
	if _, exists := snap.Days["2025-11-29"]; exists {
		t.Fatal("day 371 days before today should be outside the 371-day inclusive window")
	}
	if dStart := snap.Days["2025-11-30"]; dStart == nil || dStart.Total.TotalTokens != 2222 {
		t.Fatalf("first day of 371-day window (2025-11-30) missing or wrong: %+v", dStart)
	}
	if snap.FirstSeen[alphaID] != "2024-02-15" {
		t.Fatalf("model-alpha first_seen = %q, want 2024-02-15", snap.FirstSeen[alphaID])
	}
	if snap.FirstSeen[proID] != "2026-12-04" {
		t.Fatalf("model-nocache first_seen = %q, want 2026-12-04", snap.FirstSeen[proID])
	}

	// 2026-12-02 必须仅取 model_daily_stats（5000 tokens），不得叠加残留 daily_stats（999999）。
	d02 := snap.Days["2026-12-02"]
	if d02 == nil || d02.Total.TotalTokens != 5000 || d02.Total.RequestCount != 10 {
		t.Fatalf("2026-12-02 residual daily_stats leaked or missing: %+v", d02)
	}
	if !snap.IsDayFinal("2026-12-02") {
		t.Fatal("summarized closed day 2026-12-02 must be final even with residual daily_stats")
	}

	// 2026-12-01 空封窗日必须定型。
	if !snap.IsDayFinal("2026-12-01") {
		t.Fatal("empty closed day 2026-12-01 must be final")
	}

	// 2026-12-03 已封窗但未汇总：聚合结果应为 2000+3000=5000，且 final=false。
	d03 := snap.Days["2026-12-03"]
	if d03 == nil || d03.Total.TotalTokens != 5000 || d03.Total.RequestCount != 10 || d03.Total.SuccessCount != 9 {
		t.Fatalf("2026-12-03 unsummarized aggregate mismatch: %+v", d03)
	}
	if snap.IsDayFinal("2026-12-03") {
		t.Fatal("unsummarized closed day 2026-12-03 must not be final")
	}

	// 昨天与今天处于可写窗口，均非 final。
	if snap.IsDayFinal("2026-12-04") || snap.IsDayFinal("2026-12-05") {
		t.Fatal("open window days 2026-12-04 and 2026-12-05 must not be final")
	}

	// 验证所有三个响应都不包含任何人数/座位数字段。
	ov, err := snap.BuildOverview()
	if err != nil {
		t.Fatal(err)
	}
	assertNoHeadcountFields(t, ov)
	mq, _ := insights.ParseModelsQuery(nil)
	mr, err := snap.BuildModels(mq)
	if err != nil {
		t.Fatal(err)
	}
	assertNoHeadcountFields(t, mr)
	dq, _ := insights.ParseModelDetailQuery(nil)
	dr, err := snap.BuildModelDetail(alphaID, "model-alpha", dq)
	if err != nil {
		t.Fatal(err)
	}
	assertNoHeadcountFields(t, dr)
}

func TestServiceRetainsPreviousSnapshotOnRefreshFailure(t *testing.T) {
	ctx := context.Background()
	db := openInsightsDB(t, "2026-11-29", "2026-12-01")
	reg := registerCatalog(t, db, sampleCatalogJSON)
	alphaID, _ := reg.CanonicalID("model-alpha")
	insertSummarizedDay(t, db, "2026-11-30", map[int64]reports.Metrics{
		alphaID: {TotalTokens: 12345, InputTokens: 10000, OutputTokens: 2345, RequestCount: 7, SuccessCount: 7},
	})

	now := utcTime("2026-12-02T10:00:00Z")
	opts := insights.DefaultOptions()
	opts.Interval = time.Hour
	opts.Stagger = 30 * time.Minute
	opts.ReadTimeout = 2 * time.Second
	opts.Now = func() time.Time { return now }

	svc, err := insights.New(db.Reader, func() *models.Registry { return reg }, opts, quietLogger())
	if err != nil {
		t.Fatal(err)
	}

	// 首份快照就绪前必须返回 ErrUnavailable。
	if _, err := svc.Current(); !errors.Is(err, insights.ErrUnavailable) {
		t.Fatalf("before first refresh: err = %v, want ErrUnavailable", err)
	}

	if err := svc.Refresh(ctx); err != nil {
		t.Fatalf("first refresh failed: %v", err)
	}
	firstSnap, err := svc.Current()
	if err != nil {
		t.Fatal(err)
	}
	if firstSnap.Days["2026-11-30"].Total.TotalTokens != 12345 {
		t.Fatalf("unexpected first snapshot tokens: %+v", firstSnap.Days["2026-11-30"])
	}

	// 制造后续读取失败（清空 insights_state 触发 sql.ErrNoRows），确认返回错误且保留上一份快照。
	if _, err := db.Writer.Exec(`DELETE FROM insights_state`); err != nil {
		t.Fatal(err)
	}
	now = now.Add(5 * time.Minute)
	if err := svc.Refresh(ctx); err == nil {
		t.Fatal("expected refresh failure when insights_state row is missing")
	}

	afterFail, err := svc.Current()
	if err != nil {
		t.Fatalf("previous snapshot lost after refresh failure: %v", err)
	}
	if afterFail != firstSnap || afterFail.Tag != firstSnap.Tag || !afterFail.GeneratedAt.Equal(firstSnap.GeneratedAt) {
		t.Fatalf("snapshot changed after failed refresh: got %+v, want %+v", afterFail, firstSnap)
	}
}

func TestServiceRunStaggeredAndRequestRefresh(t *testing.T) {
	ctx := context.Background()
	db := openInsightsDB(t, "2026-11-29", "2026-12-01")
	reg := registerCatalog(t, db, sampleCatalogJSON)
	alphaID, _ := reg.CanonicalID("model-alpha")
	insertSummarizedDay(t, db, "2026-11-30", map[int64]reports.Metrics{
		alphaID: {TotalTokens: 1000, InputTokens: 600, OutputTokens: 400, RequestCount: 2, SuccessCount: 2},
	})

	opts := insights.DefaultOptions()
	opts.Interval = time.Hour
	opts.Stagger = 30 * time.Minute
	opts.ReadTimeout = 2 * time.Second
	opts.Now = func() time.Time { return utcTime("2026-12-02T12:00:00Z") }

	svc, err := insights.New(db.Reader, func() *models.Registry { return reg }, opts, quietLogger())
	if err != nil {
		t.Fatal(err)
	}

	runCtx, cancel := context.WithCancel(ctx)
	done := make(chan error, 1)
	go func() { done <- svc.Run(runCtx) }()
	t.Cleanup(func() {
		cancel()
		<-done
	})

	// 等待启动首轮刷新完成。
	var initial *insights.Snapshot
	deadline := time.Now().Add(3 * time.Second)
	for {
		snap, err := svc.Current()
		if err == nil {
			initial = snap
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("insights service did not publish initial snapshot")
		}
		time.Sleep(5 * time.Millisecond)
	}

	// 重复启动同一 Service 必须返回 ErrRunning。
	if err := svc.Run(runCtx); !errors.Is(err, insights.ErrRunning) {
		t.Fatalf("concurrent Run = %v, want ErrRunning", err)
	}

	// 写入新数据并发送 RequestRefresh，应触发异步更新并改变 ETag。
	insertSeat(t, db, 1, 1001)
	insertUnsummarizedSeatDay(t, db, "2026-12-02", 1, map[int64]reports.Metrics{
		alphaID: {TotalTokens: 500, InputTokens: 300, OutputTokens: 200, RequestCount: 1, SuccessCount: 1},
	})
	svc.RequestRefresh()

	deadline = time.Now().Add(3 * time.Second)
	for {
		snap, err := svc.Current()
		if err == nil && snap.Tag != initial.Tag {
			if snap.Days["2026-12-02"] == nil || snap.Days["2026-12-02"].Total.TotalTokens != 500 {
				t.Fatalf("updated snapshot missing new day data: %+v", snap.Days["2026-12-02"])
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("RequestRefresh did not publish updated snapshot")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestReadSnapshotFiltersZeroTokenRowsPreservesFinalMarkerAndFirstSeen(t *testing.T) {
	ctx := context.Background()
	// today = 2026-12-05, closed_before_day = 2026-12-04（04/05 可写，03 及之前封窗）。
	// 371 天快照窗口为 [2025-11-30 .. 2026-12-05]；since_day = 2024-01-01 用于覆盖窗口外 first_seen。
	db := openInsightsDB(t, "2024-01-01", "2026-12-04")
	reg := registerCatalog(t, db, `{
		"currency": "USD",
		"price_unit": "per_million_tokens",
		"models": [
			{"model_name": "model-alpha", "alias": [], "prices": {"default": {"input": "5", "output": "25", "cache_read": "0.5", "cache_write": "6.25"}}},
			{"model_name": "model-nocache", "alias": [], "prices": {"default": {"input": "30", "output": "180", "cache_read": null, "cache_write": null}}},
			{"model_name": "model-failed-only", "alias": [], "prices": {"default": {"input": "1", "output": "2", "cache_read": "0.1", "cache_write": null}}},
			{"model_name": "model-zero-success", "alias": [], "prices": {"default": {"input": "2", "output": "4", "cache_read": "0.2", "cache_write": null}}},
			{"model_name": "model-unpriced", "alias": [], "prices": {"default": {"input": null, "output": null, "cache_read": null, "cache_write": null}}}
		]
	}`)
	alphaID, _ := reg.CanonicalID("model-alpha")
	nocacheID, _ := reg.CanonicalID("model-nocache")
	failedID, _ := reg.CanonicalID("model-failed-only")
	zeroSuccessID, _ := reg.CanonicalID("model-zero-success")
	unpricedID, _ := reg.CanonicalID("model-unpriced")

	insertSeat(t, db, 1, 1001)

	// 1. 窗口外历史：model-alpha 先出现零 token 日（2024-02-10），后在 2024-02-15 首次产生正向 token。
	insertSummarizedDay(t, db, "2024-02-10", map[int64]reports.Metrics{
		alphaID:  {TotalTokens: 0, RequestCount: 5, SuccessCount: 0},
		failedID: {TotalTokens: 0, RequestCount: 8, SuccessCount: 0},
	})
	insertSummarizedDay(t, db, "2024-02-15", map[int64]reports.Metrics{
		alphaID: {TotalTokens: 1000, InputTokens: 600, OutputTokens: 400, RequestCount: 4, SuccessCount: 2},
	})

	// 2. 窗口内已汇总封窗日（2026-11-30）：活跃模型 model-alpha 当日仅有零 token 请求，应从当天明细中排除。
	insertSummarizedDay(t, db, "2026-11-30", map[int64]reports.Metrics{
		alphaID: {TotalTokens: 0, RequestCount: 6, SuccessCount: 0},
	})

	// 3. 仅有零 token 行的已汇总封窗日（2026-12-01）+ 残留 daily_stats：
	//    (day, 0) 标记行必须保留 summarized 语义，跳过残留 daily_stats 并保持 final=true、显式 "0"/"0.00"。
	insertSummarizedDay(t, db, "2026-12-01", map[int64]reports.Metrics{
		failedID:      {TotalTokens: 0, RequestCount: 10, SuccessCount: 0},
		zeroSuccessID: {TotalTokens: 0, RequestCount: 4, SuccessCount: 4, TTFTSumMS: 120, TTFTSamples: 4, LatencySumMS: 400, LatencySamples: 4},
		unpricedID:    {TotalTokens: 0, RequestCount: 2, SuccessCount: 2},
	})
	insertUnsummarizedSeatDay(t, db, "2026-12-01", 1, map[int64]reports.Metrics{
		alphaID: {TotalTokens: 888888, InputTokens: 500000, OutputTokens: 388888, RequestCount: 88, SuccessCount: 88},
	})

	// 4. 正向 token 与零 token 混存的已汇总封窗日（2026-12-02）：
	//    dd.Total 必须由过滤后的模型明细累加，保留正向日自身的失败请求（req=10, suc=7），不得混入零 token 模型的请求/耗时。
	insertSummarizedDay(t, db, "2026-12-02", map[int64]reports.Metrics{
		alphaID:       {TotalTokens: 5000, InputTokens: 3000, OutputTokens: 2000, RequestCount: 10, SuccessCount: 7, TTFTSumMS: 100, TTFTSamples: 7, LatencySumMS: 500, LatencySamples: 7},
		failedID:      {TotalTokens: 0, RequestCount: 50, SuccessCount: 0},
		zeroSuccessID: {TotalTokens: 0, RequestCount: 20, SuccessCount: 20, TTFTSumMS: 200, TTFTSamples: 20, LatencySumMS: 800, LatencySamples: 20},
	})

	// 5. 已封窗但尚未汇总且仅有零 token 行的日期（2026-12-03）：
	//    必须保持 unsummarized=true、final=false，且不写入 Days 或 first_seen。
	insertUnsummarizedSeatDay(t, db, "2026-12-03", 1, map[int64]reports.Metrics{
		failedID:  {TotalTokens: 0, RequestCount: 7, SuccessCount: 0},
		nocacheID: {TotalTokens: 0, RequestCount: 3, SuccessCount: 3},
	})

	// 6. 未汇总可写日（2026-12-04 昨天、2026-12-05 今天）：正向 token 与零 token 混存；
	//    model-nocache 在 2026-12-05 首次产生正向 token，first_seen 应跳过 2026-12-03。
	insertUnsummarizedSeatDay(t, db, "2026-12-04", 1, map[int64]reports.Metrics{
		alphaID:       {TotalTokens: 2000, InputTokens: 1200, OutputTokens: 800, RequestCount: 6, SuccessCount: 4},
		failedID:      {TotalTokens: 0, RequestCount: 30, SuccessCount: 0},
		zeroSuccessID: {TotalTokens: 0, RequestCount: 15, SuccessCount: 15},
	})
	insertUnsummarizedSeatDay(t, db, "2026-12-05", 1, map[int64]reports.Metrics{
		nocacheID: {TotalTokens: 3000, InputTokens: 2000, OutputTokens: 1000, RequestCount: 5, SuccessCount: 3},
		failedID:  {TotalTokens: 0, RequestCount: 12, SuccessCount: 0},
	})

	snap, err := insights.ReadSnapshot(ctx, db.Reader, reg, utcTime("2026-12-05T08:30:00Z"))
	if err != nil {
		t.Fatal(err)
	}

	// 仅有零 token 行的日期不进入 snap.Days。
	for _, emptyDay := range []string{"2026-11-30", "2026-12-01", "2026-12-03"} {
		if dd := snap.Days[emptyDay]; dd != nil {
			t.Fatalf("zero-token-only day %s should be omitted from snap.Days, got %+v", emptyDay, dd)
		}
	}

	// 2026-12-01（仅有零 token 行的已汇总封窗日）必须定型且跳过残留 daily_stats。
	if !snap.IsDayFinal("2026-12-01") || snap.UnsummarizedDay["2026-12-01"] {
		t.Fatalf("2026-12-01 summarized zero-token day must be final and not unsummarized: final=%v unsummarized=%v",
			snap.IsDayFinal("2026-12-01"), snap.UnsummarizedDay["2026-12-01"])
	}
	// 2026-12-03（仅有零 token 行的未汇总封窗日）必须保留 unsummarized=true、final=false。
	if snap.IsDayFinal("2026-12-03") || !snap.UnsummarizedDay["2026-12-03"] {
		t.Fatalf("2026-12-03 unsummarized zero-token day must stay non-final: final=%v unsummarized=%v",
			snap.IsDayFinal("2026-12-03"), snap.UnsummarizedDay["2026-12-03"])
	}

	// 2026-12-02：dd.Total 仅含 model-alpha，不得包含 (day, 0) 中零 token 模型的请求/成功/耗时。
	d02 := snap.Days["2026-12-02"]
	if d02 == nil || d02.ModelCount != 1 || len(d02.Models) != 1 || d02.Models[0].ModelID != alphaID ||
		d02.Total.TotalTokens != 5000 || d02.Total.RequestCount != 10 || d02.Total.SuccessCount != 7 ||
		d02.Total.TTFTSumMS != 100 || d02.Total.TTFTSamples != 7 ||
		d02.Total.LatencySumMS != 500 || d02.Total.LatencySamples != 7 {
		t.Fatalf("2026-12-02 filtered DayData mismatch: %+v", d02)
	}
	// 2026-12-04 与 2026-12-05：未汇总日同样过滤零 token 行并保留正向日完整请求/成功数。
	d04 := snap.Days["2026-12-04"]
	if d04 == nil || d04.ModelCount != 1 || d04.Models[0].ModelID != alphaID ||
		d04.Total.TotalTokens != 2000 || d04.Total.RequestCount != 6 || d04.Total.SuccessCount != 4 {
		t.Fatalf("2026-12-04 filtered DayData mismatch: %+v", d04)
	}
	d05 := snap.Days["2026-12-05"]
	if d05 == nil || d05.ModelCount != 1 || d05.Models[0].ModelID != nocacheID ||
		d05.Total.TotalTokens != 3000 || d05.Total.RequestCount != 5 || d05.Total.SuccessCount != 3 {
		t.Fatalf("2026-12-05 filtered DayData mismatch: %+v", d05)
	}

	// first_seen 跳过所有零 token 日（含 371 天窗口外和未汇总日）。
	if snap.FirstSeen[alphaID] != "2024-02-15" {
		t.Fatalf("model-alpha first_seen = %q, want 2024-02-15", snap.FirstSeen[alphaID])
	}
	if snap.FirstSeen[nocacheID] != "2026-12-05" {
		t.Fatalf("model-nocache first_seen = %q, want 2026-12-05", snap.FirstSeen[nocacheID])
	}
	for _, id := range []int64{failedID, zeroSuccessID, unpricedID} {
		if day, exists := snap.FirstSeen[id]; exists {
			t.Fatalf("zero-token-only model %d unexpectedly got first_seen=%q", id, day)
		}
	}

	// Overview 对仅有零 token 行的已汇总封窗日 2026-12-01 输出显式 "0"/"0.00" 且 final=true。
	ov, err := snap.BuildOverview()
	if err != nil {
		t.Fatal(err)
	}
	found01 := false
	for i, day := range ov.Starts {
		if day != "2026-12-01" {
			continue
		}
		found01 = true
		if !ov.Final[i] || ov.Partial[i] ||
			strVal(ov.Days.TotalTokens[i]) != "0" || strVal(ov.Days.RequestCount[i]) != "0" ||
			strVal(ov.Days.SuccessCount[i]) != "0" || strVal(ov.Days.ModelCount[i]) != "0" ||
			strVal(ov.Days.TTFTSumMS[i]) != "0.000" || strVal(ov.Days.LatencySumMS[i]) != "0.000" ||
			strVal(ov.Days.Cost[i]) != "0.00" {
			t.Fatalf("overview 2026-12-01 = final:%v partial:%v tokens:%s req:%s suc:%s models:%s ttft:%s lat:%s cost:%s",
				ov.Final[i], ov.Partial[i], strVal(ov.Days.TotalTokens[i]), strVal(ov.Days.RequestCount[i]),
				strVal(ov.Days.SuccessCount[i]), strVal(ov.Days.ModelCount[i]),
				strVal(ov.Days.TTFTSumMS[i]), strVal(ov.Days.LatencySumMS[i]), strVal(ov.Days.Cost[i]))
		}
	}
	if !found01 {
		t.Fatal("2026-12-01 not found in overview")
	}
}

func TestSnapshotTagIgnoresZeroTokenRowsAndChangesOnPositiveTokens(t *testing.T) {
	ctx := context.Background()
	db := openInsightsDB(t, "2026-11-29", "2026-12-01")
	reg := registerCatalog(t, db, sampleCatalogJSON)
	alphaID, _ := reg.CanonicalID("model-alpha")
	nocacheID, _ := reg.CanonicalID("model-nocache")
	unpricedID, _ := reg.CanonicalID("model-unpriced")
	insertSeat(t, db, 1, 1001)

	insertSummarizedDay(t, db, "2026-11-30", map[int64]reports.Metrics{
		alphaID: {TotalTokens: 1000, InputTokens: 600, OutputTokens: 400, RequestCount: 2, SuccessCount: 2},
	})

	now := utcTime("2026-12-02T12:00:00Z")
	qModels, _ := insights.ParseModelsQuery(nil)
	qDetail, _ := insights.ParseModelDetailQuery(nil)

	snapBase, err := insights.ReadSnapshot(ctx, db.Reader, reg, now)
	if err != nil {
		t.Fatal(err)
	}
	assertSameETags := func(label string, s *insights.Snapshot) {
		t.Helper()
		if s.Tag != snapBase.Tag {
			t.Fatalf("%s changed snapshot Tag: got %q, want %q", label, s.Tag, snapBase.Tag)
		}
		if s.OverviewETag() != snapBase.OverviewETag() ||
			s.ModelsETag(qModels) != snapBase.ModelsETag(qModels) ||
			s.ModelDetailETag(nocacheID, qDetail) != snapBase.ModelDetailETag(nocacheID, qDetail) {
			t.Fatalf("%s changed ETag unexpectedly", label)
		}
	}

	// 1. 已封窗但尚未汇总的零 token 日（2026-11-29 < closed_before_day）会使 final 为 false，
	//    因此必须改变 Tag/ETag；待写入 (day, 0) 完成汇总后，final 切回 true，Tag/ETag 再次变化并回到与空封窗日一致。
	insertUnsummarizedSeatDay(t, db, "2026-11-29", 1, map[int64]reports.Metrics{
		nocacheID: {TotalTokens: 0, RequestCount: 10, SuccessCount: 0},
	})
	snapClosedUnsum, err := insights.ReadSnapshot(ctx, db.Reader, reg, now)
	if err != nil {
		t.Fatal(err)
	}
	if snapClosedUnsum.IsDayFinal("2026-11-29") {
		t.Fatal("unsummarized closed zero-token day 2026-11-29 must not be final")
	}
	if snapClosedUnsum.Tag == snapBase.Tag ||
		snapClosedUnsum.OverviewETag() == snapBase.OverviewETag() ||
		snapClosedUnsum.ModelsETag(qModels) == snapBase.ModelsETag(qModels) ||
		snapClosedUnsum.ModelDetailETag(nocacheID, qDetail) == snapBase.ModelDetailETag(nocacheID, qDetail) {
		t.Fatalf("unsummarized closed zero-token day must change snapshot Tag/ETag for final=false: got %q", snapClosedUnsum.Tag)
	}
	insertSummarizedDay(t, db, "2026-11-29", map[int64]reports.Metrics{
		nocacheID: {TotalTokens: 0, RequestCount: 10, SuccessCount: 0},
	})
	snap1, err := insights.ReadSnapshot(ctx, db.Reader, reg, now)
	if err != nil {
		t.Fatal(err)
	}
	if !snap1.IsDayFinal("2026-11-29") {
		t.Fatal("summarized closed zero-token day 2026-11-29 must become final")
	}
	if snap1.Tag == snapClosedUnsum.Tag ||
		snap1.OverviewETag() == snapClosedUnsum.OverviewETag() ||
		snap1.ModelsETag(qModels) == snapClosedUnsum.ModelsETag(qModels) ||
		snap1.ModelDetailETag(nocacheID, qDetail) == snapClosedUnsum.ModelDetailETag(nocacheID, qDetail) {
		t.Fatalf("final=false->true transition on zero-token closed day must change snapshot Tag/ETag: got %q", snap1.Tag)
	}
	assertSameETags("summarized zero-token-only day", snap1)

	// 2. 向已有正向用量的已汇总日（2026-11-30）追加零 token 模型并同步更新 (day, 0) 行：Tag 与 ETag 保持不变。
	insertModelDailyRow(t, db, "2026-11-30", unpricedID, 2, 2, reports.Metrics{
		TotalTokens: 0, RequestCount: 20, SuccessCount: 20, TTFTSumMS: 300, TTFTSamples: 20,
	})
	if _, err := db.Writer.Exec(`UPDATE model_daily_stats SET request_count = request_count + 20, success_count = success_count + 20, ttft_sum_ms = ttft_sum_ms + 300, ttft_samples = ttft_samples + 20 WHERE day = '2026-11-30' AND model_id = 0`); err != nil {
		t.Fatal(err)
	}
	snap2, err := insights.ReadSnapshot(ctx, db.Reader, reg, now)
	if err != nil {
		t.Fatal(err)
	}
	assertSameETags("zero-token model added to active summarized day", snap2)

	// 3. 向未汇总可写日（今天 2026-12-02）写入零 token 明细：Tag 与 ETag 保持不变。
	insertUnsummarizedSeatDay(t, db, "2026-12-02", 1, map[int64]reports.Metrics{
		nocacheID: {TotalTokens: 0, RequestCount: 5, SuccessCount: 0},
	})
	snap3, err := insights.ReadSnapshot(ctx, db.Reader, reg, now)
	if err != nil {
		t.Fatal(err)
	}
	assertSameETags("unsummarized zero-token-only open day", snap3)

	// 4. 当正向 token 数据写入今天（2026-12-02）时，Tag 与 ETag 必须立即变化。
	if _, err := db.Writer.Exec(`DELETE FROM daily_stats WHERE day = '2026-12-02'`); err != nil {
		t.Fatal(err)
	}
	insertUnsummarizedSeatDay(t, db, "2026-12-02", 1, map[int64]reports.Metrics{
		nocacheID: {TotalTokens: 100, InputTokens: 60, OutputTokens: 40, RequestCount: 1, SuccessCount: 1},
	})
	snap4, err := insights.ReadSnapshot(ctx, db.Reader, reg, now)
	if err != nil {
		t.Fatal(err)
	}
	if snap4.Tag == snapBase.Tag || snap4.OverviewETag() == snapBase.OverviewETag() ||
		snap4.ModelsETag(qModels) == snapBase.ModelsETag(qModels) ||
		snap4.ModelDetailETag(nocacheID, qDetail) == snapBase.ModelDetailETag(nocacheID, qDetail) {
		t.Fatalf("positive-token write must change snapshot Tag and ETags: got %q", snap4.Tag)
	}
}
