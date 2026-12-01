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
		DELETE FROM schema_migrations WHERE version=3;
		INSERT INTO clients(github_id,server_id,display_name,avatar_id,created_at_ms) VALUES(42,'550e8400-e29b-41d4-a716-446655440000','v2',1,0);
		INSERT INTO daily_reports VALUES('2026-11-01',1,0);`)
	for range 2 {
		if err := storage.InitSchema(ctx, db.Writer); err != nil {
			t.Fatal(err)
		}
	}
	if queryInt(t, db.Reader, `SELECT count(*) FROM schema_migrations WHERE version=3`) != 1 ||
		queryInt(t, db.Reader, `SELECT count(*) FROM daily_reports WHERE day='2026-11-01' AND client_id=1`) != 1 ||
		queryInt(t, db.Reader, `SELECT count(*) FROM settlement_quarantine`) != 0 {
		t.Fatal("unexpected migration state")
	}
}
