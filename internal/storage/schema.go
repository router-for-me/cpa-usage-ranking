package storage

import (
	"context"
	"database/sql"
	"fmt"
)

// InitSchema atomically initializes a new database or reopens the current schema.
// It does not upgrade or convert databases from other schemas.
func InitSchema(ctx context.Context, writer *sql.DB) error {
	tx, err := writer.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin schema initialization: %w", err)
	}
	defer tx.Rollback()
	_, err = tx.ExecContext(ctx, `
	CREATE TABLE IF NOT EXISTS clients (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		github_id INTEGER NOT NULL CHECK (typeof(github_id) = 'integer' AND github_id > 0),
		server_id TEXT NOT NULL CHECK (length(server_id) = 36),
		display_name TEXT NOT NULL,
		avatar_id INTEGER NOT NULL CHECK (avatar_id > 0),
		avatar_url TEXT NOT NULL DEFAULT '' CHECK (typeof(avatar_url) = 'text' AND length(avatar_url) <= 512 AND (avatar_url = '' OR avatar_url GLOB 'https://avatars.githubusercontent.com/?*')),
		disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1)),
		created_at_ms INTEGER NOT NULL,
		ranking_hidden INTEGER NOT NULL DEFAULT 0 CHECK (ranking_hidden IN (0, 1)),
		withdrawn INTEGER NOT NULL DEFAULT 0 CHECK (withdrawn IN (0, 1))
	);
	CREATE UNIQUE INDEX IF NOT EXISTS clients_github_server_id ON clients(github_id, server_id);
	CREATE INDEX IF NOT EXISTS clients_ranking_hidden_id ON clients(ranking_hidden, id);
	CREATE TABLE IF NOT EXISTS client_writers (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		client_id INTEGER NOT NULL REFERENCES clients(id),
		token_hash BLOB NOT NULL UNIQUE
			CHECK (typeof(token_hash) = 'blob' AND length(token_hash) = 32),
		UNIQUE (id, client_id)
	);
	CREATE TABLE IF NOT EXISTS registration_requests (
		id TEXT PRIMARY KEY,
		token_hash BLOB NOT NULL CHECK (typeof(token_hash) = 'blob' AND length(token_hash) = 32),
		server_id TEXT NOT NULL CHECK (length(server_id) = 36),
		return_to TEXT NOT NULL,
		avatar_id INTEGER CHECK (avatar_id IS NULL OR (typeof(avatar_id) = 'integer' AND avatar_id > 0)),
		expires_at_ms INTEGER NOT NULL,
		stage TEXT NOT NULL CHECK (stage IN ('pending', 'authorizing', 'verifying', 'approved', 'denied', 'failed', 'completed')),
		state TEXT UNIQUE,
		browser_hash BLOB,
		verifier TEXT,
		github_id INTEGER,
		display_name TEXT,
		avatar_url TEXT CHECK (avatar_url IS NULL OR (typeof(avatar_url) = 'text' AND length(avatar_url) <= 512 AND (avatar_url = '' OR avatar_url GLOB 'https://avatars.githubusercontent.com/?*'))),
		client_id INTEGER REFERENCES clients(id)
	) WITHOUT ROWID;
	CREATE INDEX IF NOT EXISTS registration_requests_expiry ON registration_requests(expires_at_ms);
	CREATE TABLE IF NOT EXISTS models (
		id INTEGER PRIMARY KEY AUTOINCREMENT CHECK (id > 0),
		model_name TEXT NOT NULL UNIQUE
	);
	CREATE TABLE IF NOT EXISTS report_window (
		id INTEGER PRIMARY KEY CHECK (id = 1),
		closed_before_day TEXT NOT NULL
	);
	CREATE TABLE IF NOT EXISTS daily_reports (
		day TEXT NOT NULL,
		client_id INTEGER NOT NULL REFERENCES clients(id),
		received_at_ms INTEGER NOT NULL,
		PRIMARY KEY (day, client_id)
	) WITHOUT ROWID;
	CREATE TABLE IF NOT EXISTS daily_writer_versions (
		day TEXT NOT NULL,
		writer_id INTEGER NOT NULL,
		client_id INTEGER NOT NULL,
		revision INTEGER NOT NULL CHECK (revision >= 0),
		digest BLOB NOT NULL CHECK (typeof(digest) = 'blob' AND length(digest) = 32),
		PRIMARY KEY (day, writer_id),
		FOREIGN KEY (writer_id, client_id) REFERENCES client_writers(id, client_id),
		FOREIGN KEY (day, client_id) REFERENCES daily_reports(day, client_id) ON DELETE CASCADE
	) WITHOUT ROWID;
	CREATE INDEX IF NOT EXISTS daily_writer_versions_client ON daily_writer_versions(day, client_id);
	CREATE TABLE IF NOT EXISTS daily_stats (
		day TEXT NOT NULL,
		client_id INTEGER NOT NULL,
		model_id INTEGER NOT NULL CHECK (model_id >= 0),
		total_tokens INTEGER NOT NULL CHECK (total_tokens >= 0),
		input_tokens INTEGER NOT NULL CHECK (input_tokens >= 0),
		output_tokens INTEGER NOT NULL CHECK (output_tokens >= 0),
		cache_read_tokens INTEGER NOT NULL CHECK (cache_read_tokens >= 0),
		cache_write_tokens INTEGER NOT NULL CHECK (cache_write_tokens >= 0),
		reasoning_tokens INTEGER NOT NULL CHECK (reasoning_tokens >= 0),
		request_count INTEGER NOT NULL CHECK (request_count > 0),
		success_count INTEGER NOT NULL CHECK (success_count >= 0),
		ttft_sum_ms REAL NOT NULL CHECK (ttft_sum_ms >= 0),
		ttft_samples INTEGER NOT NULL CHECK (ttft_samples >= 0),
		latency_sum_ms REAL NOT NULL CHECK (latency_sum_ms >= 0),
		latency_samples INTEGER NOT NULL CHECK (latency_samples >= 0),
		PRIMARY KEY (day, client_id, model_id),
		FOREIGN KEY (day, client_id) REFERENCES daily_reports(day, client_id) ON DELETE CASCADE
	) WITHOUT ROWID;
	CREATE INDEX IF NOT EXISTS daily_stats_totals ON daily_stats(day, client_id) WHERE model_id=0;
	CREATE TABLE IF NOT EXISTS period_stats (
		kind TEXT NOT NULL CHECK (kind IN ('day', 'week', 'month', 'all')),
		start_day TEXT NOT NULL,
		model_id INTEGER NOT NULL CHECK (model_id >= 0),
		client_id INTEGER NOT NULL REFERENCES clients(id),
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
		PRIMARY KEY (kind, start_day, model_id, client_id),
		CHECK (kind <> 'day' OR model_id = 0),
		CHECK (kind <> 'all' OR start_day = '0001-01-01')
	) WITHOUT ROWID;
	CREATE TABLE IF NOT EXISTS admin_accounts (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		username TEXT NOT NULL UNIQUE,
		password_hash BLOB NOT NULL,
		created_at_ms INTEGER NOT NULL
	)`)
	if err != nil {
		return fmt.Errorf("initialize schema: %w", err)
	}
	for _, check := range []struct {
		table   string
		columns []string
	}{
		{"clients", []string{"id", "github_id", "server_id", "display_name", "avatar_id", "avatar_url", "disabled", "created_at_ms", "ranking_hidden", "withdrawn"}},
		{"registration_requests", []string{"id", "token_hash", "server_id", "return_to", "avatar_id", "expires_at_ms", "stage", "state", "browser_hash", "verifier", "github_id", "display_name", "avatar_url", "client_id"}},
	} {
		if err := requireColumns(ctx, tx, check.table, check.columns); err != nil {
			return err
		}
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit schema initialization: %w", err)
	}
	return nil
}

func requireColumns(ctx context.Context, tx *sql.Tx, table string, required []string) error {
	rows, err := tx.QueryContext(ctx, `PRAGMA table_info(`+table+`)`)
	if err != nil {
		return fmt.Errorf("inspect %s columns: %w", table, err)
	}
	defer rows.Close()
	existing := make(map[string]struct{}, len(required))
	for rows.Next() {
		var cid int
		var name, colType string
		var notNull, pk int
		var defaultValue sql.NullString
		if err := rows.Scan(&cid, &name, &colType, &notNull, &defaultValue, &pk); err != nil {
			return fmt.Errorf("scan %s column info: %w", table, err)
		}
		existing[name] = struct{}{}
	}
	if err := rows.Err(); err != nil {
		return fmt.Errorf("iterate %s column info: %w", table, err)
	}
	for _, column := range required {
		if _, ok := existing[column]; !ok {
			return fmt.Errorf("incompatible schema: table %q missing column %q", table, column)
		}
	}
	return nil
}
