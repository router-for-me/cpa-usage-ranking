package reports

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"math"
	"time"
)

var (
	// ErrDayNotClosed 表示目标 UTC 日尚未封窗，不能提前固化整日汇总。
	ErrDayNotClosed = errors.New("UTC day is not closed")
	// ErrSummaryOverflow 表示整日聚合的浮点耗时总和溢出或出现非有限值。
	ErrSummaryOverflow = errors.New("daily summary metrics overflow")
)

const defaultSummaryReadTimeout = 15 * time.Second

// Queryer 抽象 *sql.DB、*sql.Tx 与 *sql.Conn 的只读查询能力，供封窗落库与后续刷新任务复用同一聚合查询。
type Queryer interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
}

// ModelDailySummary 表示单个 UTC 日按模型汇总的结果行（ModelID=0 为全站合计）。
type ModelDailySummary struct {
	Day       string
	ModelID   int64
	SeatCount int64
	UserCount int64
	Metrics   Metrics
}

const aggregateDailyStatsSelect = `SELECT
	s.day,
	s.model_id,
	COUNT(*),
	COUNT(DISTINCT c.github_id),
	SUM(s.total_tokens),
	SUM(s.input_tokens),
	SUM(s.output_tokens),
	SUM(s.cache_read_tokens),
	SUM(s.cache_write_tokens),
	SUM(s.reasoning_tokens),
	SUM(s.request_count),
	SUM(s.success_count),
	SUM(s.ttft_sum_ms),
	SUM(s.ttft_samples),
	SUM(s.latency_sum_ms),
	SUM(s.latency_samples)
FROM daily_stats s
JOIN clients c ON c.id = s.client_id`

// AggregateDay 在给定只读连接或事务上按模型聚合单个 UTC 日的 daily_stats。
// 统计口径计入该日全部被接受的上报席位，不区分封禁、隐藏或退出状态。
func AggregateDay(ctx context.Context, q Queryer, day string) ([]ModelDailySummary, error) {
	if q == nil {
		return nil, ErrInvalid
	}
	if _, err := parseDay(day); err != nil {
		return nil, err
	}
	rows, err := q.QueryContext(ctx, aggregateDailyStatsSelect+`
WHERE s.day=?
GROUP BY s.day, s.model_id
ORDER BY s.day, s.model_id`, day)
	if err != nil {
		return nil, fmt.Errorf("aggregate daily stats for %s: %w", day, err)
	}
	defer rows.Close()
	return scanModelDailySummaries(rows)
}

func scanModelDailySummaries(rows *sql.Rows) ([]ModelDailySummary, error) {
	var summaries []ModelDailySummary
	for rows.Next() {
		var row ModelDailySummary
		if err := rows.Scan(
			&row.Day,
			&row.ModelID,
			&row.SeatCount,
			&row.UserCount,
			&row.Metrics.TotalTokens,
			&row.Metrics.InputTokens,
			&row.Metrics.OutputTokens,
			&row.Metrics.CacheReadTokens,
			&row.Metrics.CacheWriteTokens,
			&row.Metrics.ReasoningTokens,
			&row.Metrics.RequestCount,
			&row.Metrics.SuccessCount,
			&row.Metrics.TTFTSumMS,
			&row.Metrics.TTFTSamples,
			&row.Metrics.LatencySumMS,
			&row.Metrics.LatencySamples,
		); err != nil {
			return nil, fmt.Errorf("scan daily summary row: %w", err)
		}
		if math.IsInf(row.Metrics.TTFTSumMS, 0) || math.IsNaN(row.Metrics.TTFTSumMS) ||
			math.IsInf(row.Metrics.LatencySumMS, 0) || math.IsNaN(row.Metrics.LatencySumMS) {
			return nil, ErrSummaryOverflow
		}
		summaries = append(summaries, row)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate daily summary rows: %w", err)
	}
	return summaries, nil
}

// SummarizeDay 在只读连接上聚合已封窗日并经串行 writer 短事务落库到 model_daily_stats。
// 早于 insights_state.since_day、已有 (day, 0) 标记或该日无有效明细行时跳过写入并返回 (false, nil)。
func SummarizeDay(ctx context.Context, reader, db *sql.DB, writer *Writer, day string) (bool, error) {
	return summarizeDay(ctx, reader, db, writer, day, 0)
}

func summarizeDay(ctx context.Context, reader, db *sql.DB, writer *Writer, day string, readTimeout time.Duration) (bool, error) {
	if reader == nil || db == nil || writer == nil {
		return false, ErrInvalid
	}
	if _, err := parseDay(day); err != nil {
		return false, err
	}
	// 第一步在只读 WAL 快照上完成聚合，不占用串行写队列与写锁；返回前已释放读事务。
	rows, shouldWrite, err := readDaySummary(ctx, reader, day, readTimeout)
	if err != nil || !shouldWrite {
		return false, err
	}
	// 第二步经串行 writer 短事务落库：该日已封窗且结算尚未开始，两步之间原始明细不会变化。
	var wrote bool
	result, err := writer.EnqueueMaintenance(ctx, func(txctx context.Context) error {
		var err error
		wrote, err = writeDaySummary(txctx, db, day, rows)
		return err
	})
	if err != nil {
		return false, err
	}
	select {
	case <-ctx.Done():
		return false, ctx.Err()
	case err = <-result:
		if err != nil {
			return false, err
		}
		return wrote, nil
	}
}

func readDaySummary(ctx context.Context, reader *sql.DB, day string, readTimeout time.Duration) ([]ModelDailySummary, bool, error) {
	readCtx := ctx
	if readTimeout > 0 {
		var cancel context.CancelFunc
		readCtx, cancel = context.WithTimeout(ctx, readTimeout)
		defer cancel()
	}
	tx, err := reader.BeginTx(readCtx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, false, fmt.Errorf("begin day summary read: %w", err)
	}
	defer tx.Rollback()

	// 封窗水位是唯一权限依据，只汇总早于 closed_before_day 的完整封窗日。
	var closedBefore string
	err = tx.QueryRowContext(readCtx, `SELECT closed_before_day FROM report_window WHERE id=1`).Scan(&closedBefore)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, false, ErrDayNotClosed
	}
	if err != nil {
		return nil, false, fmt.Errorf("read report window watermark: %w", err)
	}
	if day >= closedBefore {
		return nil, false, ErrDayNotClosed
	}

	// 起始日之前的历史日期不进入 Insights，直接跳过以便结算照常推进。
	var sinceDay string
	err = tx.QueryRowContext(readCtx, `SELECT since_day FROM insights_state WHERE id=1`).Scan(&sinceDay)
	if err != nil {
		return nil, false, fmt.Errorf("read insights state: %w", err)
	}
	if day < sinceDay {
		return nil, false, nil
	}

	// (day, 0) 行同时作为该日已汇总的幂等标记，命中后跳过大表聚合与写事务。
	var exists int
	err = tx.QueryRowContext(readCtx, `SELECT 1 FROM model_daily_stats WHERE day=? AND model_id=0`, day).Scan(&exists)
	if err == nil {
		return nil, false, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return nil, false, fmt.Errorf("check day summary marker: %w", err)
	}

	rows, err := AggregateDay(readCtx, tx, day)
	if err != nil {
		return nil, false, err
	}
	if len(rows) == 0 {
		return nil, false, nil
	}
	if rows[0].ModelID != 0 {
		return nil, false, fmt.Errorf("daily_stats for %s missing site total row (model_id=0)", day)
	}
	return rows, true, nil
}

func writeDaySummary(ctx context.Context, writer *sql.DB, day string, rows []ModelDailySummary) (bool, error) {
	var wrote bool
	err := withReportWriter(ctx, writer, func(conn *sql.Conn) error {
		wrote = false
		tx, err := conn.BeginTx(ctx, nil)
		if err != nil {
			return fmt.Errorf("begin day summary write: %w", err)
		}
		defer tx.Rollback()
		// 写锁内再次确认没有 (day, 0) 行，保证重复或并发调用幂等。
		var exists int
		err = tx.QueryRowContext(ctx, `SELECT 1 FROM model_daily_stats WHERE day=? AND model_id=0`, day).Scan(&exists)
		if err == nil {
			return nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("recheck day summary marker: %w", err)
		}
		stmt, err := tx.PrepareContext(ctx, `INSERT INTO model_daily_stats(
			day,model_id,seat_count,user_count,
			total_tokens,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,reasoning_tokens,
			request_count,success_count,ttft_sum_ms,ttft_samples,latency_sum_ms,latency_samples
		) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
		if err != nil {
			return fmt.Errorf("prepare day summary insert: %w", err)
		}
		defer stmt.Close()
		for _, row := range rows {
			if _, err := stmt.ExecContext(ctx,
				day, row.ModelID, row.SeatCount, row.UserCount,
				row.Metrics.TotalTokens, row.Metrics.InputTokens, row.Metrics.OutputTokens,
				row.Metrics.CacheReadTokens, row.Metrics.CacheWriteTokens, row.Metrics.ReasoningTokens,
				row.Metrics.RequestCount, row.Metrics.SuccessCount,
				row.Metrics.TTFTSumMS, row.Metrics.TTFTSamples, row.Metrics.LatencySumMS, row.Metrics.LatencySamples,
			); err != nil {
				return fmt.Errorf("insert day summary model %d: %w", row.ModelID, err)
			}
		}
		if err := stmt.Close(); err != nil {
			return fmt.Errorf("close day summary statement: %w", err)
		}
		if err := tx.Commit(); err != nil {
			return fmt.Errorf("commit day summary: %w", err)
		}
		wrote = true
		return nil
	})
	return wrote, err
}
