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
