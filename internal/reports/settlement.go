package reports

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"

	"cpa-usage-ranking/internal/periods"
)

var ErrSettlementOverflow = errors.New("settlement metrics overflow")

type settlementOutcome uint8

const (
	settlementSkipped settlementOutcome = iota
	settlementMerged
	settlementQuarantined
)

// Finalize 处理一个已封窗的完整客户端日快照；正常结算或成功隔离均返回 true。
// 调用方应通过单 writer 串行调度；返回前事务已提交或回滚。
func Finalize(ctx context.Context, writer *sql.DB, day string, clientID int64) (bool, error) {
	outcome, err := finalize(ctx, writer, day, clientID)
	return outcome != settlementSkipped, err
}

func finalize(ctx context.Context, writer *sql.DB, day string, clientID int64) (settlementOutcome, error) {
	bounds, err := periods.ForDay(day)
	if err != nil || clientID <= 0 {
		return settlementSkipped, ErrInvalid
	}
	var outcome settlementOutcome
	err = withReportWriter(ctx, writer, func(conn *sql.Conn) error {
		var err error
		outcome, err = finalizeOnce(ctx, conn, bounds, clientID)
		return err
	})
	return outcome, err
}

func finalizeOnce(ctx context.Context, conn *sql.Conn, bounds periods.Boundaries, clientID int64) (settlementOutcome, error) {
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return settlementSkipped, fmt.Errorf("begin settlement: %w", err)
	}
	defer tx.Rollback()
	// 封窗水位是唯一权限依据，时钟回退时不能重新开放已封闭的日期。
	var exists int
	err = tx.QueryRowContext(ctx, `SELECT 1 FROM daily_reports WHERE day=? AND client_id=?
		AND day < (SELECT closed_before_day FROM report_window WHERE id=1)`, bounds.Day, clientID).Scan(&exists)
	if errors.Is(err, sql.ErrNoRows) {
		return settlementSkipped, nil
	}
	if err != nil {
		return settlementSkipped, fmt.Errorf("read settlement source: %w", err)
	}
	rows, err := loadStats(ctx, tx, bounds.Day, clientID)
	if err != nil {
		return settlementSkipped, err
	}
	if _, err := tx.ExecContext(ctx, `SAVEPOINT merge_snapshot`); err != nil {
		return settlementSkipped, fmt.Errorf("begin settlement savepoint: %w", err)
	}
	outcome := settlementMerged
	if err := mergeSnapshot(ctx, tx, bounds, clientID, rows); errors.Is(err, ErrSettlementOverflow) {
		// Undo every period write, but keep the outer IMMEDIATE transaction so
		// archiving and removal of the source commit together.
		if _, err := tx.ExecContext(ctx, `ROLLBACK TO merge_snapshot`); err != nil {
			return settlementSkipped, fmt.Errorf("rollback overflowing merge: %w", err)
		}
		if err := quarantine(ctx, tx, bounds.Day, clientID); err != nil {
			return settlementSkipped, err
		}
		outcome = settlementQuarantined
	} else if err != nil {
		return settlementSkipped, err
	}
	// The foreign keys cascade to daily_stats and daily_writer_versions.
	if _, err := tx.ExecContext(ctx, `DELETE FROM daily_reports WHERE day=? AND client_id=?`, bounds.Day, clientID); err != nil {
		return settlementSkipped, fmt.Errorf("delete settled report: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return settlementSkipped, fmt.Errorf("commit settlement: %w", err)
	}
	return outcome, nil
}

func mergeSnapshot(ctx context.Context, tx *sql.Tx, bounds periods.Boundaries, clientID int64, rows map[Key]Metrics) error {
	// 明细与合计是两套独立视图，不能把合计再次加入明细。
	for _, key := range sortedKeys(rows) {
		for _, p := range []struct{ kind, start string }{
			{periods.Week, bounds.WeekStart}, {periods.Month, bounds.MonthStart}, {periods.All, periods.AllStart},
		} {
			if err := mergePeriod(ctx, tx, p.kind, p.start, clientID, key, rows[key]); err != nil {
				return err
			}
		}
	}
	// 只归档成功结转的分模型行；与周期写入、源快照删除同事务，失败时一起回滚。
	const columns = `day,client_id,model_id,total_tokens,input_tokens,output_tokens,
		cache_read_tokens,cache_write_tokens,reasoning_tokens,request_count,success_count,
		ttft_sum_ms,ttft_samples,latency_sum_ms,latency_samples`
	if _, err := tx.ExecContext(ctx, `INSERT INTO client_daily_model_stats (`+columns+`)
		SELECT `+columns+` FROM daily_stats WHERE day=? AND client_id=? AND model_id>0`, bounds.Day, clientID); err != nil {
		return fmt.Errorf("archive daily model stats: %w", err)
	}
	if total, ok := rows[Key{}]; ok {
		return insertPeriod(ctx, tx, periods.Day, bounds.Day, clientID, Key{}, total)
	}
	return nil
}

func quarantine(ctx context.Context, tx *sql.Tx, day string, clientID int64) error {
	_, err := tx.ExecContext(ctx, `INSERT INTO settlement_quarantine(day,client_id,reason,payload_json,quarantined_at_ms)
		SELECT ?,?,'settlement_overflow',json_group_array(json_object(
			'model_id', model_id, 'total_tokens', total_tokens, 'input_tokens', input_tokens,
			'output_tokens', output_tokens, 'cache_read_tokens', cache_read_tokens, 'cache_write_tokens', cache_write_tokens,
			'reasoning_tokens', reasoning_tokens, 'request_count', request_count, 'success_count', success_count,
			'ttft_sum_ms', ttft_sum_ms, 'ttft_samples', ttft_samples, 'latency_sum_ms', latency_sum_ms,
			'latency_samples', latency_samples) ORDER BY model_id), ?
		FROM daily_stats WHERE day=? AND client_id=?`, day, clientID, time.Now().UnixMilli(), day, clientID)
	if err != nil {
		return fmt.Errorf("quarantine settlement: %w", err)
	}
	return nil
}

func mergePeriod(ctx context.Context, tx *sql.Tx, kind, start string, clientID int64, key Key, source Metrics) error {
	var existing Metrics
	err := tx.QueryRowContext(ctx, `SELECT total_tokens,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,reasoning_tokens,request_count,success_count,ttft_sum_ms,ttft_samples,latency_sum_ms,latency_samples
		FROM period_stats WHERE kind=? AND start_day=? AND model_id=? AND client_id=?`, kind, start, key.ModelID, clientID).
		Scan(&existing.TotalTokens, &existing.InputTokens, &existing.OutputTokens, &existing.CacheReadTokens, &existing.CacheWriteTokens, &existing.ReasoningTokens, &existing.RequestCount, &existing.SuccessCount, &existing.TTFTSumMS, &existing.TTFTSamples, &existing.LatencySumMS, &existing.LatencySamples)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return fmt.Errorf("read period: %w", err)
	}
	merged, ok := addMetrics(existing, source)
	if !ok {
		return ErrSettlementOverflow
	}
	if errors.Is(err, sql.ErrNoRows) {
		return insertPeriod(ctx, tx, kind, start, clientID, key, merged)
	}
	_, err = tx.ExecContext(ctx, `UPDATE period_stats SET total_tokens=?,input_tokens=?,output_tokens=?,cache_read_tokens=?,cache_write_tokens=?,reasoning_tokens=?,request_count=?,success_count=?,ttft_sum_ms=?,ttft_samples=?,latency_sum_ms=?,latency_samples=?
		WHERE kind=? AND start_day=? AND model_id=? AND client_id=?`,
		merged.TotalTokens, merged.InputTokens, merged.OutputTokens, merged.CacheReadTokens, merged.CacheWriteTokens, merged.ReasoningTokens, merged.RequestCount, merged.SuccessCount, merged.TTFTSumMS, merged.TTFTSamples, merged.LatencySumMS, merged.LatencySamples,
		kind, start, key.ModelID, clientID)
	if err != nil {
		return fmt.Errorf("update period: %w", err)
	}
	return nil
}

func insertPeriod(ctx context.Context, tx *sql.Tx, kind, start string, clientID int64, key Key, m Metrics) error {
	_, err := tx.ExecContext(ctx, `INSERT INTO period_stats(kind,start_day,model_id,client_id,total_tokens,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,reasoning_tokens,request_count,success_count,ttft_sum_ms,ttft_samples,latency_sum_ms,latency_samples)
		VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, kind, start, key.ModelID, clientID, m.TotalTokens, m.InputTokens, m.OutputTokens, m.CacheReadTokens, m.CacheWriteTokens, m.ReasoningTokens, m.RequestCount, m.SuccessCount, m.TTFTSumMS, m.TTFTSamples, m.LatencySumMS, m.LatencySamples)
	if err != nil {
		return fmt.Errorf("insert period: %w", err)
	}
	return nil
}
