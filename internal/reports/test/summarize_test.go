package test

import (
	"bytes"
	"context"
	"crypto/rand"
	"database/sql"
	"errors"
	"log/slog"
	"math"
	"strings"
	"testing"
	"time"

	"cpa-usage-ranking/internal/clients"
	"cpa-usage-ranking/internal/periods"
	"cpa-usage-ranking/internal/reports"
	"cpa-usage-ranking/internal/storage"
	"cpa-usage-ranking/internal/testfixture"
)

func createSeatForGitHubUser(t *testing.T, db *storage.DB, githubID int64, serverID string) int64 {
	t.Helper()
	var seatID int64
	if err := db.Writer.QueryRow(
		`INSERT INTO clients(github_id,server_id,display_name,avatar_id,created_at_ms) VALUES(?,?,'seat',1,0) RETURNING id`,
		githubID, serverID,
	).Scan(&seatID); err != nil {
		t.Fatal(err)
	}
	var hash clients.CredentialHash
	rand.Read(hash[:])
	writerID, err := testfixture.Writer(context.Background(), db.Writer, seatID, hash)
	if err != nil {
		t.Fatal(err)
	}
	if writerID <= 0 {
		t.Fatal("invalid writer id")
	}
	return seatID
}

func newSummaryWriter(t *testing.T, timeout time.Duration) *reports.Writer {
	t.Helper()
	w, err := reports.NewWriter(
		processorFunc(func(context.Context, int64, string, reports.Prepared) (int64, error) { return 0, nil }),
		reports.WriterOptions{QueueCapacity: 8, TransactionTimeout: timeout},
	)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := w.Close(context.Background()); err != nil {
			t.Error(err)
		}
	})
	return w
}

func TestSummarizeDayMultiSeatUserDedupModerationAndIdempotency(t *testing.T) {
	ctx := context.Background()
	db := reportDB(t)
	if _, err := db.Writer.Exec(`UPDATE insights_state SET since_day='2026-11-01' WHERE id=1`); err != nil {
		t.Fatal(err)
	}
	reg := reportRegistry(t, db, `{"model_name":"alpha","alias":[],"prices":{}},{"model_name":"beta","alias":[],"prices":{}}`)
	alphaID, ok := reg.CanonicalID("alpha")
	if !ok {
		t.Fatal("missing alpha model")
	}
	betaID, ok := reg.CanonicalID("beta")
	if !ok {
		t.Fatal("missing beta model")
	}

	// 同一 GitHub 用户 100 拥有两个座位（s1、s2）；另有封禁、隐藏、退出及空上报座位。
	s1 := createSeatForGitHubUser(t, db, 100, "550e8400-e29b-41d4-a716-446655440001")
	s2 := createSeatForGitHubUser(t, db, 100, "550e8400-e29b-41d4-a716-446655440002")
	s3 := createSeatForGitHubUser(t, db, 200, "550e8400-e29b-41d4-a716-446655440001")
	s4 := createSeatForGitHubUser(t, db, 300, "550e8400-e29b-41d4-a716-446655440001")
	sEmpty := createSeatForGitHubUser(t, db, 400, "550e8400-e29b-41d4-a716-446655440001")

	now := instant("2026-11-01T12:00:00Z")
	store := reports.NewStore(db.Writer, reg, func() time.Time { return now })
	// 通过 writer_id 上报（本用例新建库里 client_id 与 writer_id 顺序一一对应）。
	m1Alpha := reports.Item{
		Model: "alpha", TotalTokens: 100, InputTokens: 60, OutputTokens: 40,
		CacheReadTokens: 20, CacheWriteTokens: 5, ReasoningTokens: 10,
		RequestCount: 4, SuccessCount: 3, TTFTAvgMS: number(12.5), TTFTSamples: 2,
		LatencyAvgMS: number(50), LatencySamples: 4,
	}
	m1Beta := reports.Item{
		Model: "beta", TotalTokens: 50, InputTokens: 30, OutputTokens: 20,
		CacheReadTokens: 10, CacheWriteTokens: 0, ReasoningTokens: 5,
		RequestCount: 2, SuccessCount: 2, TTFTAvgMS: number(10), TTFTSamples: 2,
		LatencyAvgMS: number(25), LatencySamples: 2,
	}
	m2Alpha := reports.Item{
		Model: "alpha", TotalTokens: 200, InputTokens: 120, OutputTokens: 80,
		CacheReadTokens: 40, CacheWriteTokens: 10, ReasoningTokens: 20,
		RequestCount: 5, SuccessCount: 5, TTFTAvgMS: number(20), TTFTSamples: 5,
		LatencyAvgMS: number(60), LatencySamples: 5,
	}
	m3Beta := reports.Item{
		Model: "beta", TotalTokens: 70, InputTokens: 50, OutputTokens: 20,
		CacheReadTokens: 15, CacheWriteTokens: 5, ReasoningTokens: 0,
		RequestCount: 3, SuccessCount: 2, TTFTAvgMS: number(30), TTFTSamples: 1,
		LatencyAvgMS: number(40), LatencySamples: 3,
	}
	m4Alpha := reports.Item{
		Model: "alpha", TotalTokens: 30, InputTokens: 20, OutputTokens: 10,
		CacheReadTokens: 5, CacheWriteTokens: 0, ReasoningTokens: 2,
		RequestCount: 1, SuccessCount: 1, TTFTAvgMS: number(15), TTFTSamples: 1,
		LatencyAvgMS: number(30), LatencySamples: 1,
	}
	for _, entry := range []struct {
		writerID int64
		items    []reports.Item
	}{
		{s1, []reports.Item{m1Alpha, m1Beta}},
		{s2, []reports.Item{m2Alpha}},
		{s3, []reports.Item{m3Beta}},
		{s4, []reports.Item{m4Alpha}},
		{sEmpty, nil},
	} {
		if _, err := store.Apply(ctx, entry.writerID, "2026-11-01", prepared(t, 1, entry.items...)); err != nil {
			t.Fatal(err)
		}
	}
	// 上报后分别标记封禁、隐藏、退出，验证整日汇总计入全部已接受上报且不判断座位状态。
	if _, err := db.Writer.Exec(`UPDATE clients SET disabled=1 WHERE id=?;
		UPDATE clients SET ranking_hidden=1 WHERE id=?;
		UPDATE clients SET withdrawn=1 WHERE id=?`, s2, s3, s4); err != nil {
		t.Fatal(err)
	}

	w := newSummaryWriter(t, time.Second)
	// 未封窗日必须拒绝提前落库。
	if wrote, err := reports.SummarizeDay(ctx, db.Reader, db.Writer, w, "2026-11-01"); !errors.Is(err, reports.ErrDayNotClosed) || wrote {
		t.Fatalf("open day summarize = (%v, %v), want (false, ErrDayNotClosed)", wrote, err)
	}
	if scalar(t, db.Reader, `SELECT count(*) FROM model_daily_stats`) != 0 {
		t.Fatal("open day wrote summary rows")
	}

	// 验证可复用的 AggregateDay 支持在只读事务上直接读取未封窗日（供后续 PR2 刷新任务复用）。
	roTx, err := db.Reader.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		t.Fatal(err)
	}
	preview, err := reports.AggregateDay(ctx, roTx, "2026-11-01")
	_ = roTx.Rollback()
	if err != nil {
		t.Fatalf("AggregateDay on read-only tx: %v", err)
	}
	if len(preview) != 3 {
		t.Fatalf("preview rows = %d, want 3", len(preview))
	}

	// 推进封窗水位后执行整日汇总。
	if err := reports.AdvanceWindow(ctx, db.Writer, instant("2026-11-03T00:00:00Z")); err != nil {
		t.Fatal(err)
	}
	wrote, err := reports.SummarizeDay(ctx, db.Reader, db.Writer, w, "2026-11-01")
	if err != nil || !wrote {
		t.Fatalf("SummarizeDay = (%v, %v), want (true, nil)", wrote, err)
	}

	type wantRow struct {
		seats, users int64
		m            reports.Metrics
	}
	want := map[int64]wantRow{
		0: {
			seats: 4, users: 3, // s1/s2 合并为一个 GitHub 用户；sEmpty 无 daily_stats 行不计入
			m: reports.Metrics{
				TotalTokens: 450, InputTokens: 280, OutputTokens: 170,
				CacheReadTokens: 90, CacheWriteTokens: 20, ReasoningTokens: 37,
				RequestCount: 15, SuccessCount: 13,
				TTFTSumMS: 190, TTFTSamples: 11, LatencySumMS: 700, LatencySamples: 15,
			},
		},
		alphaID: {
			seats: 3, users: 2, // s1, s2 (github 100), s4 (github 300)
			m: reports.Metrics{
				TotalTokens: 330, InputTokens: 200, OutputTokens: 130,
				CacheReadTokens: 65, CacheWriteTokens: 15, ReasoningTokens: 32,
				RequestCount: 10, SuccessCount: 9,
				TTFTSumMS: 140, TTFTSamples: 8, LatencySumMS: 530, LatencySamples: 10,
			},
		},
		betaID: {
			seats: 2, users: 2, // s1 (github 100), s3 (github 200)
			m: reports.Metrics{
				TotalTokens: 120, InputTokens: 80, OutputTokens: 40,
				CacheReadTokens: 25, CacheWriteTokens: 5, ReasoningTokens: 5,
				RequestCount: 5, SuccessCount: 4,
				TTFTSumMS: 50, TTFTSamples: 3, LatencySumMS: 170, LatencySamples: 5,
			},
		},
	}
	if scalar(t, db.Reader, `SELECT count(*) FROM model_daily_stats WHERE day='2026-11-01'`) != int64(len(want)) {
		t.Fatal("unexpected number of model_daily_stats rows")
	}
	for modelID, expected := range want {
		var seats, users int64
		var got reports.Metrics
		if err := db.Reader.QueryRow(`SELECT seat_count,user_count,
			total_tokens,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,reasoning_tokens,
			request_count,success_count,ttft_sum_ms,ttft_samples,latency_sum_ms,latency_samples
			FROM model_daily_stats WHERE day='2026-11-01' AND model_id=?`, modelID).Scan(
			&seats, &users,
			&got.TotalTokens, &got.InputTokens, &got.OutputTokens,
			&got.CacheReadTokens, &got.CacheWriteTokens, &got.ReasoningTokens,
			&got.RequestCount, &got.SuccessCount,
			&got.TTFTSumMS, &got.TTFTSamples, &got.LatencySumMS, &got.LatencySamples,
		); err != nil {
			t.Fatalf("model %d: %v", modelID, err)
		}
		if seats != expected.seats || users != expected.users || got != expected.m {
			t.Fatalf("model %d got seats=%d users=%d metrics=%+v, want seats=%d users=%d metrics=%+v",
				modelID, seats, users, got, expected.seats, expected.users, expected.m)
		}
	}

	// 删除部分原始明细模拟中途重启，重复调用 SummarizeDay 必须幂等跳过且保留完整汇总。
	if _, err := db.Writer.Exec(`DELETE FROM daily_reports WHERE day='2026-11-01' AND client_id=?`, s1); err != nil {
		t.Fatal(err)
	}
	wrote, err = reports.SummarizeDay(ctx, db.Reader, db.Writer, w, "2026-11-01")
	if err != nil || wrote {
		t.Fatalf("repeat SummarizeDay = (%v, %v), want (false, nil)", wrote, err)
	}
	if scalar(t, db.Reader, `SELECT total_tokens FROM model_daily_stats WHERE day='2026-11-01' AND model_id=0`) != 450 {
		t.Fatal("repeat SummarizeDay altered existing summary")
	}
}

func TestMaintenanceSummarizesBeforeDeleteSkipsBeforeSinceDayAndAllowsEmptyDay(t *testing.T) {
	ctx := context.Background()
	db := reportDB(t)
	if _, err := db.Writer.Exec(`UPDATE insights_state SET since_day='2026-11-02' WHERE id=1`); err != nil {
		t.Fatal(err)
	}
	s1 := createSeatForGitHubUser(t, db, 100, "550e8400-e29b-41d4-a716-446655440001")
	s2 := createSeatForGitHubUser(t, db, 100, "550e8400-e29b-41d4-a716-446655440002")

	// 2026-11-01（早于起始日）：不汇总，照常结算。
	// 2026-11-02（起始日当天）：先汇总写入 model_daily_stats，再逐座位结算删除。
	// 2026-11-03（空上报日）：不写入 model_daily_stats，直接放行结算删除。
	for _, id := range []int64{s1, s2} {
		if _, err := db.Writer.Exec(`
			INSERT INTO daily_reports VALUES('2026-11-01',?,0),('2026-11-02',?,0),('2026-11-03',?,0);
			INSERT INTO daily_stats VALUES('2026-11-01',?,0,10,10,0,0,0,0,1,1,1,1,0,0);
			INSERT INTO daily_stats VALUES('2026-11-01',?,1,10,10,0,0,0,0,1,1,1,1,0,0);
			INSERT INTO daily_stats VALUES('2026-11-02',?,0,25,25,0,0,0,0,2,2,4,2,0,0);
			INSERT INTO daily_stats VALUES('2026-11-02',?,1,25,25,0,0,0,0,2,2,4,2,0,0)`,
			id, id, id, id, id, id, id); err != nil {
			t.Fatal(err)
		}
	}
	if err := reports.AdvanceWindow(ctx, db.Writer, instant("2026-11-05T00:00:00Z")); err != nil {
		t.Fatal(err)
	}

	// 记录写入 model_daily_stats 与删除 daily_reports 的顺序，严格验证「先汇总、后删除」。
	if _, err := db.Writer.Exec(`
		CREATE TABLE audit_events(seq INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT NOT NULL, day TEXT NOT NULL);
		CREATE TRIGGER audit_summary AFTER INSERT ON model_daily_stats BEGIN
			INSERT INTO audit_events(action, day) VALUES('summary', NEW.day);
		END;
		CREATE TRIGGER audit_delete AFTER DELETE ON daily_reports BEGIN
			INSERT INTO audit_events(action, day) VALUES('delete', OLD.day);
		END`); err != nil {
		t.Fatal(err)
	}

	opts := reports.DefaultMaintenanceOptions()
	opts.BatchSize = 2
	opts.Rounds = 4
	opts.Interval = 15 * time.Millisecond
	opts.DailyRetentionDays = reports.MaxDailyRetentionDays
	_, cancel, done := startMaintenance(t, db, opts, slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil)),
		processorFunc(func(context.Context, int64, string, reports.Prepared) (int64, error) { return 0, nil }))
	waitFor(t, func() bool { return scalar(t, db.Reader, `SELECT count(*) FROM daily_reports`) == 0 })
	cancel()
	<-done

	// 起始日之前与空日不写入 model_daily_stats，但都已正常结算删除。
	if scalar(t, db.Reader, `SELECT count(*) FROM model_daily_stats WHERE day IN ('2026-11-01','2026-11-03')`) != 0 {
		t.Fatal("unexpected summary rows for pre-since_day or empty day")
	}
	if scalar(t, db.Reader, `SELECT count(*) FROM period_stats WHERE kind='day' AND start_day='2026-11-01'`) != 2 ||
		scalar(t, db.Reader, `SELECT count(*) FROM period_stats WHERE kind='day' AND start_day='2026-11-02'`) != 2 ||
		scalar(t, db.Reader, `SELECT count(*) FROM period_stats WHERE kind='day' AND start_day='2026-11-03'`) != 0 {
		t.Fatal("period_stats settlement results mismatch")
	}
	var seats, users, total int64
	if err := db.Reader.QueryRow(`SELECT seat_count,user_count,total_tokens FROM model_daily_stats WHERE day='2026-11-02' AND model_id=0`).Scan(&seats, &users, &total); err != nil {
		t.Fatal(err)
	}
	if seats != 2 || users != 1 || total != 50 {
		t.Fatalf("2026-11-02 summary = (seats=%d, users=%d, total=%d), want (2, 1, 50)", seats, users, total)
	}

	// 验证 2026-11-02 的所有 summary 插入均严格早于该日第一次 daily_reports 删除。
	maxSummarySeq := scalar(t, db.Reader, `SELECT max(seq) FROM audit_events WHERE day='2026-11-02' AND action='summary'`)
	minDeleteSeq := scalar(t, db.Reader, `SELECT min(seq) FROM audit_events WHERE day='2026-11-02' AND action='delete'`)
	if maxSummarySeq >= minDeleteSeq {
		t.Fatalf("summary did not complete before deletion: maxSummarySeq=%d minDeleteSeq=%d", maxSummarySeq, minDeleteSeq)
	}
}

func TestMaintenanceSkipsAllSeatsOfDayOnSummaryFailureAndRetries(t *testing.T) {
	t.Run("integer-overflow-skips-whole-day-across-pages", func(t *testing.T) {
		ctx := context.Background()
		db := reportDB(t)
		if _, err := db.Writer.Exec(`UPDATE insights_state SET since_day='2026-11-01' WHERE id=1`); err != nil {
			t.Fatal(err)
		}
		// 2026-11-01 放 5 个座位（BatchSize=2 跨越 3 页），前两个座位相加触发 SQLite SUM int64 溢出。
		var maxDay1Seat int64
		for i := range 5 {
			id := createReportClient(t, db)
			maxDay1Seat = id
			tokens := int64(10)
			if i < 2 {
				tokens = 5_000_000_000_000_000_000
			}
			if _, err := db.Writer.Exec(`
				INSERT INTO daily_reports VALUES('2026-11-01',?,0);
				INSERT INTO daily_stats VALUES('2026-11-01',?,0,?,?,0,0,0,0,1,1,1,1,0,0);
				INSERT INTO daily_stats VALUES('2026-11-01',?,1,?,?,0,0,0,0,1,1,1,1,0,0)`,
				id, id, tokens, tokens, id, tokens, tokens); err != nil {
				t.Fatal(err)
			}
		}
		// 2026-11-02 放 3 个健康座位，验证前一天失败不会阻断后续健康日期。
		for range 3 {
			id := createReportClient(t, db)
			if _, err := db.Writer.Exec(`
				INSERT INTO daily_reports VALUES('2026-11-02',?,0);
				INSERT INTO daily_stats VALUES('2026-11-02',?,0,20,20,0,0,0,0,1,1,1,1,0,0);
				INSERT INTO daily_stats VALUES('2026-11-02',?,1,20,20,0,0,0,0,1,1,1,1,0,0)`,
				id, id, id); err != nil {
				t.Fatal(err)
			}
		}
		if err := reports.AdvanceWindow(ctx, db.Writer, instant("2026-11-04T00:00:00Z")); err != nil {
			t.Fatal(err)
		}

		var logs bytes.Buffer
		opts := reports.DefaultMaintenanceOptions()
		opts.BatchSize = 2
		opts.Rounds = 4
		opts.Interval = 15 * time.Millisecond
		opts.Cooldown = 2 * time.Second
		opts.DailyRetentionDays = reports.MaxDailyRetentionDays
		_, cancel, done := startMaintenance(t, db, opts, slog.New(slog.NewTextHandler(&logs, nil)),
			processorFunc(func(context.Context, int64, string, reports.Prepared) (int64, error) { return 0, nil }))
		waitFor(t, func() bool {
			return scalar(t, db.Reader, `SELECT count(*) FROM daily_reports WHERE day='2026-11-02'`) == 0
		})
		time.Sleep(100 * time.Millisecond)
		cancel()
		<-done

		if scalar(t, db.Reader, `SELECT count(*) FROM daily_reports WHERE day='2026-11-01'`) != 5 ||
			scalar(t, db.Reader, `SELECT count(*) FROM period_stats WHERE client_id<=?`, maxDay1Seat) != 0 ||
			scalar(t, db.Reader, `SELECT count(*) FROM model_daily_stats WHERE day='2026-11-01'`) != 0 {
			t.Fatal("failing day settled or deleted some seats despite summary overflow")
		}
		if scalar(t, db.Reader, `SELECT total_tokens FROM model_daily_stats WHERE day='2026-11-02' AND model_id=0`) != 60 ||
			scalar(t, db.Reader, `SELECT count(*) FROM period_stats WHERE kind='day' AND start_day='2026-11-02'`) != 3 {
			t.Fatal("healthy subsequent day did not summarize and settle")
		}
		if !strings.Contains(logs.String(), "day summary failed") {
			t.Fatalf("expected day summary failed warning, got logs: %s", logs.String())
		}
	})

	t.Run("transient-summary-error-skips-whole-day-then-recovers", func(t *testing.T) {
		ctx := context.Background()
		db := reportDB(t)
		if _, err := db.Writer.Exec(`UPDATE insights_state SET since_day='2026-11-01' WHERE id=1`); err != nil {
			t.Fatal(err)
		}
		var maxDay1Seat int64
		for range 5 {
			id := createReportClient(t, db)
			maxDay1Seat = id
			if _, err := db.Writer.Exec(`
				INSERT INTO daily_reports VALUES('2026-11-01',?,0);
				INSERT INTO daily_stats VALUES('2026-11-01',?,0,12,12,0,0,0,0,1,1,1,1,0,0);
				INSERT INTO daily_stats VALUES('2026-11-01',?,1,12,12,0,0,0,0,1,1,1,1,0,0)`,
				id, id, id); err != nil {
				t.Fatal(err)
			}
		}
		for range 2 {
			id := createReportClient(t, db)
			if _, err := db.Writer.Exec(`
				INSERT INTO daily_reports VALUES('2026-11-02',?,0);
				INSERT INTO daily_stats VALUES('2026-11-02',?,0,7,7,0,0,0,0,1,1,1,1,0,0);
				INSERT INTO daily_stats VALUES('2026-11-02',?,1,7,7,0,0,0,0,1,1,1,1,0,0)`,
				id, id, id); err != nil {
				t.Fatal(err)
			}
		}
		if err := reports.AdvanceWindow(ctx, db.Writer, instant("2026-11-04T00:00:00Z")); err != nil {
			t.Fatal(err)
		}
		// 在全站合计/已汇总标记行 (model_id=0) 写入之后、首个模型行 (model_id=1) 写入前触发失败，验证整批写入在同一事务里完整回滚。
		if _, err := db.Writer.Exec(`CREATE TRIGGER fail_summary BEFORE INSERT ON model_daily_stats WHEN NEW.day='2026-11-01' AND NEW.model_id=1 BEGIN SELECT RAISE(ABORT,'injected summary failure'); END`); err != nil {
			t.Fatal(err)
		}

		opts := reports.DefaultMaintenanceOptions()
		opts.BatchSize = 2
		opts.Rounds = 4
		opts.Interval = 15 * time.Millisecond
		opts.Cooldown = 200 * time.Millisecond
		opts.DailyRetentionDays = reports.MaxDailyRetentionDays
		_, cancel, done := startMaintenance(t, db, opts, slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil)),
			processorFunc(func(context.Context, int64, string, reports.Prepared) (int64, error) { return 0, nil }))
		waitFor(t, func() bool {
			return scalar(t, db.Reader, `SELECT count(*) FROM daily_reports WHERE day='2026-11-02'`) == 0
		})
		if scalar(t, db.Reader, `SELECT count(*) FROM daily_reports WHERE day='2026-11-01'`) != 5 ||
			scalar(t, db.Reader, `SELECT count(*) FROM period_stats WHERE client_id<=?`, maxDay1Seat) != 0 ||
			scalar(t, db.Reader, `SELECT count(*) FROM model_daily_stats WHERE day='2026-11-01'`) != 0 {
			t.Fatal("failed day settled seats while summary was failing")
		}

		// 移除注入故障后，冷却结束的下一轮应先汇总再完成全部 5 个座位的结算。
		if _, err := db.Writer.Exec(`DROP TRIGGER fail_summary`); err != nil {
			t.Fatal(err)
		}
		waitFor(t, func() bool {
			return scalar(t, db.Reader, `SELECT count(*) FROM daily_reports`) == 0
		})
		cancel()
		<-done

		if scalar(t, db.Reader, `SELECT seat_count FROM model_daily_stats WHERE day='2026-11-01' AND model_id=0`) != 5 ||
			scalar(t, db.Reader, `SELECT total_tokens FROM model_daily_stats WHERE day='2026-11-01' AND model_id=0`) != 60 ||
			scalar(t, db.Reader, `SELECT count(*) FROM model_daily_stats WHERE day='2026-11-01'`) != 2 ||
			scalar(t, db.Reader, `SELECT count(*) FROM period_stats WHERE kind='day' AND start_day='2026-11-01'`) != 5 {
			t.Fatal("recovered day did not summarize all 5 seats and settle cleanly")
		}
	})

	t.Run("float-duration-overflow-rejected", func(t *testing.T) {
		ctx := context.Background()
		db := reportDB(t)
		if _, err := db.Writer.Exec(`UPDATE insights_state SET since_day='2026-11-01' WHERE id=1`); err != nil {
			t.Fatal(err)
		}
		for range 2 {
			id := createReportClient(t, db)
			if _, err := db.Writer.Exec(`
				INSERT INTO daily_reports VALUES('2026-11-01',?,0);
				INSERT INTO daily_stats VALUES('2026-11-01',?,0,10,10,0,0,0,0,1,1,?,1,0,0);
				INSERT INTO daily_stats VALUES('2026-11-01',?,1,10,10,0,0,0,0,1,1,?,1,0,0)`,
				id, id, math.MaxFloat64, id, math.MaxFloat64); err != nil {
				t.Fatal(err)
			}
		}
		if err := reports.AdvanceWindow(ctx, db.Writer, instant("2026-11-03T00:00:00Z")); err != nil {
			t.Fatal(err)
		}
		w := newSummaryWriter(t, time.Second)
		if wrote, err := reports.SummarizeDay(ctx, db.Reader, db.Writer, w, "2026-11-01"); !errors.Is(err, reports.ErrSummaryOverflow) || wrote {
			t.Fatalf("float overflow summarize = (%v, %v), want (false, ErrSummaryOverflow)", wrote, err)
		}
		if scalar(t, db.Reader, `SELECT count(*) FROM model_daily_stats`) != 0 {
			t.Fatal("float overflow wrote partial summary")
		}
	})
}

func TestPruneDoesNotAffectModelDailyStatsOrInsightsState(t *testing.T) {
	ctx := context.Background()
	db := reportDB(t)
	id := createReportClient(t, db)
	oldDay := "2020-01-01"
	periodFixture(t, db, periods.Day, oldDay, id, 0)
	periodFixture(t, db, periods.Week, "2019-12-30", id, 0)
	if _, err := db.Writer.Exec(`INSERT INTO model_daily_stats VALUES(?,0,1,1,100,60,40,10,0,0,2,2,10,2,20,2),(?,1,1,1,100,60,40,10,0,0,2,2,10,2,20,2)`, oldDay, oldDay); err != nil {
		t.Fatal(err)
	}
	now := instant("2026-11-15T12:00:00Z")
	for _, kind := range []string{periods.Day, periods.Week} {
		deleted, err := reports.Prune(ctx, db.Writer, now, 7, kind, 10)
		if err != nil || deleted != 1 {
			t.Fatalf("prune %s: deleted=%d err=%v", kind, deleted, err)
		}
	}
	if scalar(t, db.Reader, `SELECT count(*) FROM period_stats`) != 0 {
		t.Fatal("expired period_stats were not pruned")
	}
	if scalar(t, db.Reader, `SELECT count(*) FROM model_daily_stats WHERE day=?`, oldDay) != 2 ||
		scalar(t, db.Reader, `SELECT count(*) FROM insights_state WHERE id=1`) != 1 {
		t.Fatal("Prune deleted permanent model_daily_stats or insights_state rows")
	}
}

func TestSummarizeDayHonorsExternalLockTimeoutAndRecovers(t *testing.T) {
	ctx := context.Background()
	db := reportDB(t)
	if _, err := db.Writer.Exec(`UPDATE insights_state SET since_day='2026-11-01' WHERE id=1`); err != nil {
		t.Fatal(err)
	}
	seedClosedReports(t, db, 2)
	var path string
	if err := db.Reader.QueryRow(`SELECT file FROM pragma_database_list WHERE name='main'`).Scan(&path); err != nil {
		t.Fatal(err)
	}
	lock, err := sql.Open("sqlite3", path)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	if _, err := lock.Exec(`BEGIN IMMEDIATE`); err != nil {
		t.Fatal(err)
	}
	locked := true
	defer func() {
		if locked {
			_, _ = lock.Exec(`ROLLBACK`)
		}
	}()

	w := newSummaryWriter(t, 120*time.Millisecond)
	start := time.Now()
	wrote, err := reports.SummarizeDay(ctx, db.Reader, db.Writer, w, "2026-11-01")
	if wrote || !errors.Is(err, context.DeadlineExceeded) || time.Since(start) > 1500*time.Millisecond {
		t.Fatalf("expected fast deadline exceeded under external lock, got wrote=%v err=%v elapsed=%v", wrote, err, time.Since(start))
	}
	if scalar(t, db.Reader, `SELECT count(*) FROM model_daily_stats`) != 0 {
		t.Fatal("locked summary wrote rows")
	}
	if scalar(t, db.Writer, `PRAGMA busy_timeout`) != 5000 {
		t.Fatal("busy_timeout was not restored after locked summary")
	}

	if _, err := lock.Exec(`ROLLBACK`); err != nil {
		t.Fatal(err)
	}
	locked = false

	wrote, err = reports.SummarizeDay(ctx, db.Reader, db.Writer, w, "2026-11-01")
	if err != nil || !wrote {
		t.Fatalf("recovery after unlock = (%v, %v), want (true, nil)", wrote, err)
	}
	if scalar(t, db.Reader, `SELECT seat_count FROM model_daily_stats WHERE day='2026-11-01' AND model_id=0`) != 2 {
		t.Fatal("recovered summary missing expected rows")
	}
}

func TestSummarizeDayDirectSkipPathsAndQueryPlan(t *testing.T) {
	ctx := context.Background()
	db := reportDB(t)
	if _, err := db.Writer.Exec(`UPDATE insights_state SET since_day='2026-11-02' WHERE id=1`); err != nil {
		t.Fatal(err)
	}
	id := createReportClient(t, db)
	if _, err := db.Writer.Exec(`
		INSERT INTO daily_reports VALUES('2026-11-01',?,0),('2026-11-02',?,0);
		INSERT INTO daily_stats VALUES('2026-11-01',?,0,10,10,0,0,0,0,1,1,1,1,0,0)`, id, id, id); err != nil {
		t.Fatal(err)
	}
	if err := reports.AdvanceWindow(ctx, db.Writer, instant("2026-11-04T00:00:00Z")); err != nil {
		t.Fatal(err)
	}
	w := newSummaryWriter(t, time.Second)

	// 起始日之前跳过，不写入。
	if wrote, err := reports.SummarizeDay(ctx, db.Reader, db.Writer, w, "2026-11-01"); err != nil || wrote {
		t.Fatalf("pre-since_day summarize = (%v, %v), want (false, nil)", wrote, err)
	}
	// 空日跳过，不写入。
	if wrote, err := reports.SummarizeDay(ctx, db.Reader, db.Writer, w, "2026-11-02"); err != nil || wrote {
		t.Fatalf("empty day summarize = (%v, %v), want (false, nil)", wrote, err)
	}
	if scalar(t, db.Reader, `SELECT count(*) FROM model_daily_stats`) != 0 {
		t.Fatal("skip paths unexpectedly wrote model_daily_stats")
	}

	// 验证聚合查询命中 daily_stats 主键前缀索引。
	rows, err := db.Reader.Query(`EXPLAIN QUERY PLAN SELECT s.day, s.model_id, COUNT(*), COUNT(DISTINCT c.github_id),
		SUM(s.total_tokens) FROM daily_stats s JOIN clients c ON c.id = s.client_id
		WHERE s.day=? GROUP BY s.day, s.model_id ORDER BY s.day, s.model_id`, "2026-11-01")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var plan strings.Builder
	for rows.Next() {
		var id, parent, notused int
		var detail string
		if err := rows.Scan(&id, &parent, &notused, &detail); err != nil {
			t.Fatal(err)
		}
		plan.WriteString(detail)
		plan.WriteByte('\n')
	}
	if !strings.Contains(plan.String(), "SEARCH s USING PRIMARY KEY (day=?)") {
		t.Fatalf("aggregate query did not use daily_stats primary key prefix: %s", plan.String())
	}
}
