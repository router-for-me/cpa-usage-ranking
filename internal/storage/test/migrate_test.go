package test

import (
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"cpa-usage-ranking/internal/storage"
)

func sqlMigration(version int, statements ...string) storage.Migration {
	return storage.Migration{Version: version, Apply: func(ctx context.Context, tx *sql.Tx) error {
		for _, statement := range statements {
			if _, err := tx.ExecContext(ctx, statement); err != nil {
				return err
			}
		}
		return nil
	}}
}

func TestEmptyMigrationsOnlyCreateLedger(t *testing.T) {
	db := openDatabase(t, filepath.Join(t.TempDir(), "ranking.db"))
	for range 2 {
		if err := storage.Migrate(context.Background(), db.Writer, nil); err != nil {
			t.Fatal(err)
		}
	}
	if queryInt(t, db.Reader, "SELECT COUNT(*) FROM sqlite_schema WHERE type='table'") != 1 {
		t.Fatal("empty catalog created unexpected tables")
	}
	if queryInt(t, db.Reader, "SELECT COUNT(*) FROM schema_migrations") != 0 {
		t.Fatal("empty catalog recorded a version")
	}
}

func TestMigrationsSkipAppliedVersionsAndContinueAfterReopen(t *testing.T) {
	path := filepath.Join(t.TempDir(), "ranking.db")
	db := openDatabase(t, path)
	calls := 0
	first := storage.Migration{Version: 1, Apply: func(ctx context.Context, tx *sql.Tx) error {
		calls++
		_, err := tx.ExecContext(ctx, "CREATE TABLE sample (value INTEGER); INSERT INTO sample VALUES (1)")
		return err
	}}
	for range 2 {
		if err := storage.Migrate(context.Background(), db.Writer, []storage.Migration{first}); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	db = openDatabase(t, path)
	migrations := []storage.Migration{first, sqlMigration(2, "UPDATE sample SET value=2")}
	for range 2 {
		if err := storage.Migrate(context.Background(), db.Writer, migrations); err != nil {
			t.Fatal(err)
		}
	}
	if calls != 1 {
		t.Fatalf("version 1 applied %d times", calls)
	}
	if queryInt(t, db.Reader, "SELECT value FROM sample") != 2 || queryInt(t, db.Reader, "SELECT COUNT(*) FROM schema_migrations") != 2 {
		t.Fatal("new version did not persist exactly once")
	}
}

func TestFailedMigrationRollsBackDDLDataAndVersion(t *testing.T) {
	db := openDatabase(t, filepath.Join(t.TempDir(), "ranking.db"))
	first := sqlMigration(1, "CREATE TABLE sample (value INTEGER)", "INSERT INTO sample VALUES (1)")
	changes := sqlMigration(2, "ALTER TABLE sample ADD COLUMN note TEXT", "UPDATE sample SET value=2", "CREATE TABLE scratch (value INTEGER)")
	failure := errors.New("injected migration failure")
	second := storage.Migration{Version: 2, Apply: func(ctx context.Context, tx *sql.Tx) error {
		if err := changes.Apply(ctx, tx); err != nil {
			return err
		}
		return failure
	}}
	err := storage.Migrate(context.Background(), db.Writer, []storage.Migration{first, second, sqlMigration(3, "CREATE TABLE later (value INTEGER)")})
	if !errors.Is(err, failure) || !strings.Contains(err.Error(), "migration 2") {
		t.Fatalf("migration error: %v", err)
	}
	if queryInt(t, db.Reader, "SELECT value FROM sample") != 1 {
		t.Fatal("failed migration changed data")
	}
	if queryInt(t, db.Reader, "SELECT COUNT(*) FROM pragma_table_info('sample') WHERE name='note'") != 0 {
		t.Fatal("ALTER TABLE was not rolled back")
	}
	if queryInt(t, db.Reader, "SELECT COUNT(*) FROM sqlite_schema WHERE name IN ('scratch','later')") != 0 {
		t.Fatal("failed or subsequent migration created a table")
	}
	if queryInt(t, db.Reader, "SELECT COUNT(*) FROM schema_migrations") != 1 {
		t.Fatal("prior commit lost or failed version recorded")
	}
	if err := storage.Migrate(context.Background(), db.Writer, []storage.Migration{first, changes}); err != nil {
		t.Fatal(err)
	}
	if queryInt(t, db.Reader, "SELECT value FROM sample") != 2 {
		t.Fatal("failed version could not be retried")
	}
}

func TestVersionRecordFailureAlsoRollsBackMigration(t *testing.T) {
	db := openDatabase(t, filepath.Join(t.TempDir(), "ranking.db"))
	if err := storage.Migrate(context.Background(), db.Writer, nil); err != nil {
		t.Fatal(err)
	}
	execSQL(t, db.Writer, "CREATE TRIGGER block_version BEFORE INSERT ON schema_migrations BEGIN SELECT RAISE(ABORT, 'blocked version record'); END")
	err := storage.Migrate(context.Background(), db.Writer, []storage.Migration{sqlMigration(1, "CREATE TABLE sample (value INTEGER)")})
	if err == nil || !strings.Contains(err.Error(), "record version") {
		t.Fatalf("version record error: %v", err)
	}
	if queryInt(t, db.Reader, "SELECT COUNT(*) FROM sqlite_schema WHERE name='sample'") != 0 || queryInt(t, db.Reader, "SELECT COUNT(*) FROM schema_migrations") != 0 {
		t.Fatal("migration changes and version record were not atomic")
	}
}

func TestMigrationCommitFailureRollsBack(t *testing.T) {
	db := openDatabase(t, filepath.Join(t.TempDir(), "ranking.db"))
	execSQL(t, db.Writer, "CREATE TABLE parent (id INTEGER PRIMARY KEY); CREATE TABLE child (parent_id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)")
	// 延迟外键检查使 Apply 和版本写入都成功，直到 COMMIT 才产生真实 SQLite 错误。
	err := storage.Migrate(context.Background(), db.Writer, []storage.Migration{sqlMigration(1, "INSERT INTO child VALUES (99)")})
	if err == nil || !strings.Contains(err.Error(), "commit") {
		t.Fatalf("commit error: %v", err)
	}
	if queryInt(t, db.Reader, "SELECT COUNT(*) FROM child") != 0 || queryInt(t, db.Reader, "SELECT COUNT(*) FROM schema_migrations") != 0 {
		t.Fatal("failed commit persisted data or version")
	}
}

func TestCancelledMigrationRollsBack(t *testing.T) {
	db := openDatabase(t, filepath.Join(t.TempDir(), "ranking.db"))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	migration := storage.Migration{Version: 1, Apply: func(ctx context.Context, tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, "CREATE TABLE sample (value INTEGER)"); err != nil {
			return err
		}
		cancel()
		return ctx.Err()
	}}
	if err := storage.Migrate(ctx, db.Writer, []storage.Migration{migration}); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancellation error: %v", err)
	}
	if queryInt(t, db.Reader, "SELECT COUNT(*) FROM sqlite_schema WHERE name='sample'") != 0 || queryInt(t, db.Reader, "SELECT COUNT(*) FROM schema_migrations") != 0 {
		t.Fatal("cancelled migration persisted changes")
	}
}

func TestConcurrentMigrationsApplyOnce(t *testing.T) {
	path := filepath.Join(t.TempDir(), "ranking.db")
	one, two := openDatabase(t, path), openDatabase(t, path)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	var calls atomic.Int32
	migrations := []storage.Migration{{Version: 1, Apply: func(ctx context.Context, tx *sql.Tx) error {
		calls.Add(1)
		_, err := tx.ExecContext(ctx, "CREATE TABLE sample (value INTEGER); INSERT INTO sample VALUES (1)")
		return err
	}}}
	start := make(chan struct{})
	results := make(chan error, 2)
	for _, db := range []*storage.DB{one, two} {
		go func() { <-start; results <- storage.Migrate(ctx, db.Writer, migrations) }()
	}
	close(start)
	for range 2 {
		if err := <-results; err != nil {
			t.Fatal(err)
		}
	}
	if calls.Load() != 1 || queryInt(t, one.Reader, "SELECT COUNT(*) FROM sample") != 1 || queryInt(t, one.Reader, "SELECT COUNT(*) FROM schema_migrations") != 1 {
		t.Fatal("concurrent startup duplicated a migration")
	}
}

func TestInvalidMigrationDeclarationsFailBeforeChanges(t *testing.T) {
	for name, migrations := range map[string][]storage.Migration{
		"zero": {sqlMigration(0)}, "negative": {sqlMigration(-1)},
		"duplicate": {sqlMigration(1), sqlMigration(1)}, "descending": {sqlMigration(2), sqlMigration(1)},
		"missing-function": {{Version: 1}},
	} {
		t.Run(name, func(t *testing.T) {
			db := openDatabase(t, filepath.Join(t.TempDir(), "ranking.db"))
			if err := storage.Migrate(context.Background(), db.Writer, migrations); err == nil {
				t.Fatal("expected invalid declaration error")
			}
			if queryInt(t, db.Reader, "SELECT COUNT(*) FROM sqlite_schema WHERE type='table'") != 0 {
				t.Fatal("invalid declaration changed database")
			}
		})
	}
}

func TestMigrationInitializationErrorIsReturned(t *testing.T) {
	db := openDatabase(t, filepath.Join(t.TempDir(), "ranking.db"))
	err := storage.Migrate(context.Background(), db.Reader, nil)
	if err == nil || !strings.Contains(err.Error(), "create migration ledger") {
		t.Fatalf("initialization error: %v", err)
	}
}

func TestNewerSchemaMigrationVersionIsRejectedWithoutMutatingSchema(t *testing.T) {
	db := openDatabase(t, filepath.Join(t.TempDir(), "ranking.db"))
	if err := storage.InitSchema(context.Background(), db.Writer); err != nil {
		t.Fatal(err)
	}
	// 模拟未来更高版本已移除某个基线索引并记录版本 99：旧二进制必须在提交前完整回滚基线 DDL。
	execSQL(t, db.Writer, `DROP INDEX clients_ranking_hidden_id; INSERT INTO schema_migrations(version) VALUES (99)`)
	if err := storage.InitSchema(context.Background(), db.Writer); err == nil || !strings.Contains(err.Error(), "unsupported schema migration version 99") {
		t.Fatalf("expected newer schema version rejection, got: %v", err)
	}
	if queryInt(t, db.Reader, "SELECT COUNT(*) FROM sqlite_schema WHERE name='clients_ranking_hidden_id'") != 0 {
		t.Fatal("rejected newer schema still committed baseline DDL")
	}
	if err := storage.Migrate(context.Background(), db.Writer, []storage.Migration{sqlMigration(1, "SELECT 1")}); err == nil || !strings.Contains(err.Error(), "unsupported schema migration version 99") {
		t.Fatalf("expected Migrate newer version rejection, got: %v", err)
	}
}

func TestV2UpgradesToQuarantineWithoutChangingPendingReports(t *testing.T) {
	ctx := context.Background()
	db := openDatabase(t, filepath.Join(t.TempDir(), "v2.db"))
	if err := storage.InitSchema(ctx, db.Writer); err != nil {
		t.Fatal(err)
	}
	execSQL(t, db.Writer, `DROP TABLE settlement_quarantine;
		DROP TABLE model_daily_stats;
		DROP TABLE insights_state;
		DROP TABLE client_daily_model_stats;
		DELETE FROM schema_migrations WHERE version>=3;
		INSERT INTO clients(github_id,server_id,display_name,avatar_id,created_at_ms) VALUES(42,'550e8400-e29b-41d4-a716-446655440000','v2',1,0);
		INSERT INTO daily_reports VALUES('2026-11-01',1,0);`)
	for range 2 {
		if err := storage.InitSchema(ctx, db.Writer); err != nil {
			t.Fatal(err)
		}
	}
	if queryInt(t, db.Reader, `SELECT count(*) FROM schema_migrations WHERE version=3`) != 1 ||
		queryInt(t, db.Reader, `SELECT count(*) FROM schema_migrations WHERE version=4`) != 1 ||
		queryInt(t, db.Reader, `SELECT count(*) FROM sqlite_schema WHERE type='table' AND name IN ('model_daily_stats','insights_state')`) != 2 ||
		queryInt(t, db.Reader, `SELECT count(*) FROM insights_state`) != 1 ||
		queryInt(t, db.Reader, `SELECT count(*) FROM model_daily_stats`) != 0 ||
		queryInt(t, db.Reader, `SELECT count(*) FROM daily_reports WHERE day='2026-11-01' AND client_id=1`) != 1 ||
		queryInt(t, db.Reader, `SELECT count(*) FROM settlement_quarantine`) != 0 {
		t.Fatal("unexpected migration state")
	}
}

func TestV3UpgradesToV4InsightsWithReportWindowAndIdempotentReopen(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "v3.db")
	db := openDatabase(t, path)
	if err := storage.InitSchema(ctx, db.Writer); err != nil {
		t.Fatal(err)
	}
	// 回退到 v3 状态并填充历史明细与已结汇总，验证迁移仅建表并记录起始日、绝不回填历史数据。
	execSQL(t, db.Writer, `DROP TABLE model_daily_stats;
		DROP TABLE insights_state;
		DROP TABLE client_daily_model_stats;
		DELETE FROM schema_migrations WHERE version>=4;
		INSERT INTO clients(id,github_id,server_id,display_name,avatar_id,created_at_ms)
			VALUES(1,42,'550e8400-e29b-41d4-a716-446655440000','v3-user',1,0);
		INSERT INTO report_window(id,closed_before_day) VALUES(1,'2026-11-28');
		INSERT INTO daily_reports(day,client_id,received_at_ms) VALUES('2026-11-29',1,100);
		INSERT INTO daily_stats VALUES('2026-11-29',1,0,500,300,200,100,0,0,5,5,50,5,250,5);
		INSERT INTO period_stats VALUES('all','0001-01-01',0,1,1000,600,400,200,0,0,10,10,100,10,500,10)`)

	if err := storage.InitSchema(ctx, db.Writer); err != nil {
		t.Fatalf("v3 -> v4 migration failed: %v", err)
	}
	var sinceDay string
	if err := db.Reader.QueryRow(`SELECT since_day FROM insights_state WHERE id=1`).Scan(&sinceDay); err != nil {
		t.Fatal(err)
	}
	if sinceDay != "2026-11-28" {
		t.Fatalf("since_day = %q, want 2026-11-28", sinceDay)
	}
	if queryInt(t, db.Reader, `SELECT count(*) FROM schema_migrations WHERE version=4`) != 1 ||
		queryInt(t, db.Reader, `SELECT count(*) FROM model_daily_stats`) != 0 ||
		queryInt(t, db.Reader, `SELECT count(*) FROM daily_stats WHERE day='2026-11-29' AND client_id=1`) != 1 ||
		queryInt(t, db.Reader, `SELECT count(*) FROM period_stats WHERE kind='all' AND client_id=1`) != 1 {
		t.Fatal("v3 -> v4 migration altered existing stats or unexpectedly backfilled model_daily_stats")
	}

	// 推进封窗水位并重新打开后再次 InitSchema 必须幂等且不覆盖起始日。
	execSQL(t, db.Writer, `UPDATE report_window SET closed_before_day='2026-12-05' WHERE id=1`)
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	db = openDatabase(t, path)
	for range 2 {
		if err := storage.InitSchema(ctx, db.Writer); err != nil {
			t.Fatalf("idempotent reopen failed: %v", err)
		}
	}
	if err := db.Reader.QueryRow(`SELECT since_day FROM insights_state WHERE id=1`).Scan(&sinceDay); err != nil {
		t.Fatal(err)
	}
	if sinceDay != "2026-11-28" {
		t.Fatalf("reopen overwrote since_day to %q", sinceDay)
	}
}

func TestV4UpgradesToClientDailyModelStatsWithoutBackfill(t *testing.T) {
	ctx := context.Background()
	db := openDatabase(t, filepath.Join(t.TempDir(), "v4.db"))
	if err := storage.InitSchema(ctx, db.Writer); err != nil {
		t.Fatal(err)
	}
	execSQL(t, db.Writer, `DROP TABLE client_daily_model_stats;
		DELETE FROM schema_migrations WHERE version=5;
		INSERT INTO clients(id,github_id,server_id,display_name,avatar_id,created_at_ms)
			VALUES(1,42,'550e8400-e29b-41d4-a716-446655440000','v4-user',1,0);
		INSERT INTO period_stats VALUES('day','2026-11-01',0,1,10,10,0,0,0,0,1,1,0,0,0,0);
		INSERT INTO daily_reports VALUES('2026-11-02',1,0);
		INSERT INTO daily_stats VALUES('2026-11-02',1,1,20,20,0,0,0,0,1,1,0,0,0,0)`)
	for range 2 {
		if err := storage.InitSchema(ctx, db.Writer); err != nil {
			t.Fatal(err)
		}
	}
	if queryInt(t, db.Reader, `SELECT count(*) FROM schema_migrations WHERE version=5`) != 1 ||
		queryInt(t, db.Reader, `SELECT count(*) FROM client_daily_model_stats`) != 0 ||
		queryInt(t, db.Reader, `SELECT total_tokens FROM period_stats`) != 10 ||
		queryInt(t, db.Reader, `SELECT total_tokens FROM daily_stats`) != 20 {
		t.Fatal("migration changed existing stats or backfilled the archive")
	}
	const insert = `INSERT INTO client_daily_model_stats VALUES('2026-11-01',1,?,10,10,0,0,0,0,1,1,0,0,0,0)`
	if _, err := db.Writer.Exec(insert, 1); err != nil {
		t.Fatal(err)
	}
	for _, model := range []int{0, -1, 1} {
		if _, err := db.Writer.Exec(insert, model); err == nil {
			t.Fatalf("accepted invalid or duplicate model %d", model)
		}
	}
	execSQL(t, db.Writer, `ALTER TABLE client_daily_model_stats RENAME COLUMN latency_samples TO missing`)
	if err := storage.InitSchema(ctx, db.Writer); err == nil || !strings.Contains(err.Error(), "incompatible schema") {
		t.Fatalf("expected missing archive column rejection, got %v", err)
	}
}

func TestV4InitializesSinceDayToUTCYesterdayWithoutReportWindow(t *testing.T) {
	ctx := context.Background()
	db := openDatabase(t, filepath.Join(t.TempDir(), "fresh-v4.db"))
	utcYesterday := func(now time.Time) string {
		u := now.UTC()
		return time.Date(u.Year(), u.Month(), u.Day(), 0, 0, 0, 0, time.UTC).AddDate(0, 0, -1).Format("2006-01-02")
	}
	before := utcYesterday(time.Now())
	if err := storage.InitSchema(ctx, db.Writer); err != nil {
		t.Fatal(err)
	}
	after := utcYesterday(time.Now())
	var sinceDay string
	if err := db.Reader.QueryRow(`SELECT since_day FROM insights_state WHERE id=1`).Scan(&sinceDay); err != nil {
		t.Fatal(err)
	}
	if sinceDay != before && sinceDay != after {
		t.Fatalf("since_day = %q, want UTC yesterday (%q or %q)", sinceDay, before, after)
	}
}

func TestV4SchemaConstraintsAndRequiredColumns(t *testing.T) {
	ctx := context.Background()
	db := openDatabase(t, filepath.Join(t.TempDir(), "v4-constraints.db"))
	if err := storage.InitSchema(ctx, db.Writer); err != nil {
		t.Fatal(err)
	}
	if queryInt(t, db.Reader, `SELECT count(*) FROM sqlite_schema WHERE type='table' AND name='model_daily_stats' AND sql LIKE '%WITHOUT ROWID%'`) != 1 {
		t.Fatal("model_daily_stats missing WITHOUT ROWID")
	}
	const insert = `INSERT INTO model_daily_stats(
		day,model_id,seat_count,user_count,
		total_tokens,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,reasoning_tokens,
		request_count,success_count,ttft_sum_ms,ttft_samples,latency_sum_ms,latency_samples
	) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
	if _, err := db.Writer.Exec(insert, "2026-12-01", 0, 3, 2, 100, 60, 40, 20, 5, 10, 4, 3, 12.5, 2, 40.0, 4); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer.Exec(insert, "2026-12-01", 1, 2, 2, 100, 60, 40, 20, 5, 10, 4, 3, 12.5, 2, 40.0, 4); err != nil {
		t.Fatal(err)
	}
	for name, args := range map[string][]any{
		"duplicate-pk":       {"2026-12-01", 0, 1, 1, 1, 1, 0, 0, 0, 0, 1, 1, 0.0, 0, 0.0, 0},
		"negative-model":     {"2026-12-02", -1, 1, 1, 1, 1, 0, 0, 0, 0, 1, 1, 0.0, 0, 0.0, 0},
		"negative-seats":     {"2026-12-02", 0, -1, 0, 1, 1, 0, 0, 0, 0, 1, 1, 0.0, 0, 0.0, 0},
		"users-exceed-seats": {"2026-12-02", 0, 1, 2, 1, 1, 0, 0, 0, 0, 1, 1, 0.0, 0, 0.0, 0},
		"zero-requests":      {"2026-12-02", 0, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0.0, 0, 0.0, 0},
		"non-integer-tokens": {"2026-12-02", 0, 1, 1, 9.5, 1, 0, 0, 0, 0, 1, 1, 0.0, 0, 0.0, 0},
		"non-integer-seats":  {"2026-12-02", 0, 1.5, 1, 1, 1, 0, 0, 0, 0, 1, 1, 0.0, 0, 0.0, 0},
		"negative-ttft":      {"2026-12-02", 0, 1, 1, 1, 1, 0, 0, 0, 0, 1, 1, -0.1, 0, 0.0, 0},
	} {
		if _, err := db.Writer.Exec(insert, args...); err == nil {
			t.Fatalf("model_daily_stats accepted invalid row %s", name)
		}
	}
	if _, err := db.Writer.Exec(`INSERT INTO insights_state(id,since_day) VALUES(2,'2026-12-01')`); err == nil {
		t.Fatal("insights_state accepted id != 1")
	}

	// verifyCurrentSchema 必须拒绝缺失 model_daily_stats 或 insights_state 必需列的库。
	for name, tamper := range map[string]string{
		"missing-model-daily-column": `DROP TABLE model_daily_stats; CREATE TABLE model_daily_stats(day TEXT NOT NULL, model_id INTEGER NOT NULL, PRIMARY KEY(day, model_id)) WITHOUT ROWID`,
		"missing-insights-state":     `DROP TABLE insights_state`,
	} {
		t.Run(name, func(t *testing.T) {
			broken := openDatabase(t, filepath.Join(t.TempDir(), name+".db"))
			if err := storage.InitSchema(ctx, broken.Writer); err != nil {
				t.Fatal(err)
			}
			execSQL(t, broken.Writer, tamper)
			if err := storage.InitSchema(ctx, broken.Writer); err == nil || !strings.Contains(err.Error(), "incompatible schema") {
				t.Fatalf("expected incompatible schema error, got %v", err)
			}
		})
	}
}
