package storage

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"
)

// Migration 声明单个正整数递增版本的数据库迁移；已发布的版本与行为保持不可变。
// Apply 仅通过传入的事务执行数据库操作，不自行提交、回滚或产生外部副作用。
type Migration struct {
	Version int
	Apply   func(context.Context, *sql.Tx) error
}

// Migrate 按版本顺序逐笔执行未应用的迁移，每个版本的结构/数据变更与版本记录处于同一事务。
// writer 应使用 Open 返回的串行写连接池；无迁移项时仅初始化 schema_migrations 账本表。
func Migrate(ctx context.Context, writer *sql.DB, migrations []Migration) error {
	maxVersion := 0
	for _, migration := range migrations {
		if migration.Version <= maxVersion || migration.Apply == nil {
			return fmt.Errorf("invalid migration %d: versions must be positive and increasing, and Apply must be set", migration.Version)
		}
		maxVersion = migration.Version
	}
	if err := ensureMigrationLedger(ctx, writer, maxVersion); err != nil {
		return err
	}
	for _, migration := range migrations {
		if err := applyMigration(ctx, writer, migration); err != nil {
			return fmt.Errorf("migration %d: %w", migration.Version, err)
		}
	}
	return nil
}

func ensureMigrationLedger(ctx context.Context, writer *sql.DB, maxVersion int) error {
	tx, err := writer.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("create migration ledger: %w", err)
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `CREATE TABLE IF NOT EXISTS schema_migrations (
		version INTEGER PRIMARY KEY CHECK (typeof(version) = 'integer' AND version > 0)
	)`); err != nil {
		return fmt.Errorf("create migration ledger: %w", err)
	}
	var appliedMax int
	if err := tx.QueryRowContext(ctx, `SELECT COALESCE(MAX(version), 0) FROM schema_migrations`).Scan(&appliedMax); err != nil {
		return fmt.Errorf("inspect migration ledger: %w", err)
	}
	if appliedMax > maxVersion {
		return fmt.Errorf("unsupported schema migration version %d (supported up to %d)", appliedMax, maxVersion)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit migration ledger: %w", err)
	}
	return nil
}

func applyMigration(ctx context.Context, writer *sql.DB, migration Migration) error {
	// 写池以 IMMEDIATE 开启事务：获取写锁后再查询版本账本，防止并发启动重复执行同一迁移。
	tx, err := writer.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin: %w", err)
	}
	defer tx.Rollback()
	var applied int
	if err := tx.QueryRowContext(ctx, "SELECT COUNT(*) FROM schema_migrations WHERE version = ?", migration.Version).Scan(&applied); err != nil {
		return fmt.Errorf("read version: %w", err)
	}
	if applied == 0 {
		if err := migration.Apply(ctx, tx); err != nil {
			return fmt.Errorf("apply: %w", err)
		}
		if _, err := tx.ExecContext(ctx, "INSERT INTO schema_migrations (version) VALUES (?)", migration.Version); err != nil {
			return fmt.Errorf("record version: %w", err)
		}
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit: %w", err)
	}
	return nil
}

// Quarantine has no foreign key to daily_reports: it survives deletion of the
// pending snapshot and its cascading stats and writer revisions.
func migrateV3AddSettlementQuarantine(ctx context.Context, tx *sql.Tx) error {
	_, err := tx.ExecContext(ctx, `CREATE TABLE settlement_quarantine (
		day TEXT NOT NULL,
		client_id INTEGER NOT NULL,
		reason TEXT NOT NULL,
		payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
		quarantined_at_ms INTEGER NOT NULL,
		PRIMARY KEY (day, client_id)
	) WITHOUT ROWID`)
	return err
}

// migrateV4AddInsights 创建 Insights 永久日汇总表与起始日状态表，不回填历史数据。
// since_day 取迁移时的 closed_before_day（库里无记录时取 UTC 昨天），确保该日起的原始明细尚未封窗删除。
func migrateV4AddInsights(ctx context.Context, tx *sql.Tx) error {
	if _, err := tx.ExecContext(ctx, `CREATE TABLE model_daily_stats (
		day TEXT NOT NULL,
		model_id INTEGER NOT NULL CHECK (typeof(model_id) = 'integer' AND model_id >= 0),
		seat_count INTEGER NOT NULL CHECK (typeof(seat_count) = 'integer' AND seat_count >= 0),
		user_count INTEGER NOT NULL CHECK (typeof(user_count) = 'integer' AND user_count >= 0 AND user_count <= seat_count),
		total_tokens INTEGER NOT NULL CHECK (typeof(total_tokens) = 'integer' AND total_tokens >= 0),
		input_tokens INTEGER NOT NULL CHECK (typeof(input_tokens) = 'integer' AND input_tokens >= 0),
		output_tokens INTEGER NOT NULL CHECK (typeof(output_tokens) = 'integer' AND output_tokens >= 0),
		cache_read_tokens INTEGER NOT NULL CHECK (typeof(cache_read_tokens) = 'integer' AND cache_read_tokens >= 0),
		cache_write_tokens INTEGER NOT NULL CHECK (typeof(cache_write_tokens) = 'integer' AND cache_write_tokens >= 0),
		reasoning_tokens INTEGER NOT NULL CHECK (typeof(reasoning_tokens) = 'integer' AND reasoning_tokens >= 0),
		request_count INTEGER NOT NULL CHECK (typeof(request_count) = 'integer' AND request_count > 0),
		success_count INTEGER NOT NULL CHECK (typeof(success_count) = 'integer' AND success_count >= 0),
		ttft_sum_ms REAL NOT NULL CHECK (ttft_sum_ms >= 0),
		ttft_samples INTEGER NOT NULL CHECK (typeof(ttft_samples) = 'integer' AND ttft_samples >= 0),
		latency_sum_ms REAL NOT NULL CHECK (latency_sum_ms >= 0),
		latency_samples INTEGER NOT NULL CHECK (typeof(latency_samples) = 'integer' AND latency_samples >= 0),
		PRIMARY KEY (day, model_id)
	) WITHOUT ROWID`); err != nil {
		return fmt.Errorf("create model_daily_stats: %w", err)
	}
	if _, err := tx.ExecContext(ctx, `CREATE TABLE insights_state (
		id INTEGER PRIMARY KEY CHECK (id = 1),
		since_day TEXT NOT NULL
	)`); err != nil {
		return fmt.Errorf("create insights_state: %w", err)
	}
	var sinceDay string
	err := tx.QueryRowContext(ctx, `SELECT closed_before_day FROM report_window WHERE id = 1`).Scan(&sinceDay)
	if errors.Is(err, sql.ErrNoRows) {
		now := time.Now().UTC()
		sinceDay = time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC).AddDate(0, 0, -1).Format("2006-01-02")
	} else if err != nil {
		return fmt.Errorf("read report_window watermark: %w", err)
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO insights_state (id, since_day) VALUES (1, ?)`, sinceDay); err != nil {
		return fmt.Errorf("initialize insights_state: %w", err)
	}
	return nil
}

// 已结明细只关联席位，不能随 daily_reports 的源快照级联删除。旧的周期汇总无法拆回逐日明细。
func migrateV5AddClientDailyModelStats(ctx context.Context, tx *sql.Tx) error {
	_, err := tx.ExecContext(ctx, `CREATE TABLE client_daily_model_stats (
		day TEXT NOT NULL,
		client_id INTEGER NOT NULL REFERENCES clients(id),
		model_id INTEGER NOT NULL CHECK (typeof(model_id) = 'integer' AND model_id > 0),
		total_tokens INTEGER NOT NULL CHECK (typeof(total_tokens) = 'integer' AND total_tokens >= 0),
		input_tokens INTEGER NOT NULL CHECK (typeof(input_tokens) = 'integer' AND input_tokens >= 0),
		output_tokens INTEGER NOT NULL CHECK (typeof(output_tokens) = 'integer' AND output_tokens >= 0),
		cache_read_tokens INTEGER NOT NULL CHECK (typeof(cache_read_tokens) = 'integer' AND cache_read_tokens >= 0),
		cache_write_tokens INTEGER NOT NULL CHECK (typeof(cache_write_tokens) = 'integer' AND cache_write_tokens >= 0),
		reasoning_tokens INTEGER NOT NULL CHECK (typeof(reasoning_tokens) = 'integer' AND reasoning_tokens >= 0),
		request_count INTEGER NOT NULL CHECK (typeof(request_count) = 'integer' AND request_count > 0),
		success_count INTEGER NOT NULL CHECK (typeof(success_count) = 'integer' AND success_count >= 0),
		ttft_sum_ms REAL NOT NULL CHECK (ttft_sum_ms >= 0),
		ttft_samples INTEGER NOT NULL CHECK (typeof(ttft_samples) = 'integer' AND ttft_samples >= 0),
		latency_sum_ms REAL NOT NULL CHECK (latency_sum_ms >= 0),
		latency_samples INTEGER NOT NULL CHECK (typeof(latency_samples) = 'integer' AND latency_samples >= 0),
		PRIMARY KEY (day, client_id, model_id)
	) WITHOUT ROWID`)
	return err
}
