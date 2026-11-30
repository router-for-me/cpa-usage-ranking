package test

import (
	"context"
	"database/sql"
	"path/filepath"
	"testing"

	"cpa-usage-ranking/internal/storage"
)

func queryInt(t *testing.T, db *sql.DB, query string) int {
	t.Helper()
	var value int
	if err := db.QueryRow(query).Scan(&value); err != nil {
		t.Fatal(err)
	}
	return value
}

func TestCurrentSchemaInitializesAndReopens(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "ranking.db")
	db := openDatabase(t, path)
	if err := storage.InitSchema(ctx, db.Writer); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"schema_migrations", "clients", "client_writers", "registration_requests", "models", "report_window", "daily_reports", "daily_writer_versions", "daily_stats", "period_stats", "admin_accounts"} {
		var count int
		if err := db.Reader.QueryRow("SELECT count(*) FROM sqlite_schema WHERE type='table' AND name=?", name).Scan(&count); err != nil || count != 1 {
			t.Fatalf("missing table %s: %v", name, err)
		}
	}
	if queryInt(t, db.Reader, "SELECT count(*) FROM schema_migrations") != storage.CurrentSchemaVersion ||
		queryInt(t, db.Reader, "SELECT COALESCE(MAX(version), 0) FROM schema_migrations") != storage.CurrentSchemaVersion ||
		queryInt(t, db.Reader, "SELECT count(*) FROM clients") != 0 || queryInt(t, db.Reader, "SELECT count(*) FROM models") != 0 {
		t.Fatal("initialization did not record expected schema_migrations or seeded unexpected data")
	}
	execSQL(t, db.Writer, `INSERT INTO clients(github_id,server_id,display_name,avatar_id,created_at_ms) VALUES(1,'550e8400-e29b-41d4-a716-446655440000','preserved',1,123)`)
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	db = openDatabase(t, path)
	for range 2 {
		if err := storage.InitSchema(ctx, db.Writer); err != nil {
			t.Fatal(err)
		}
	}
	if queryInt(t, db.Reader, "SELECT count(*) FROM clients WHERE display_name='preserved' AND avatar_url='' AND ranking_hidden=0 AND created_at_ms=123") != 1 ||
		queryInt(t, db.Reader, "SELECT count(*) FROM schema_migrations") != storage.CurrentSchemaVersion {
		t.Fatal("reinitialization changed existing data or migration ledger")
	}
}

func TestSchemaInitializationRollsBackOnError(t *testing.T) {
	db := openDatabase(t, filepath.Join(t.TempDir(), "ranking.db"))
	// A conflicting index name causes initialization to fail after creating tables.
	execSQL(t, db.Writer, `CREATE TABLE blocker(value INTEGER); CREATE TABLE clients_ranking_hidden_id(value INTEGER)`)
	if err := storage.InitSchema(context.Background(), db.Writer); err == nil {
		t.Fatal("initialization unexpectedly succeeded")
	}
	if queryInt(t, db.Reader, "SELECT count(*) FROM sqlite_schema WHERE name IN ('clients','schema_migrations')") != 0 {
		t.Fatal("failed initialization left partial schema")
	}
}

func TestFormerClientSchemaIsNotMigratedOrBackfilled(t *testing.T) {
	t.Run("legacy token_hash clients table", func(t *testing.T) {
		db := openDatabase(t, filepath.Join(t.TempDir(), "legacy.db"))
		execSQL(t, db.Writer, `CREATE TABLE clients(id INTEGER PRIMARY KEY, token_hash BLOB NOT NULL UNIQUE);
			INSERT INTO clients VALUES(42,zeroblob(32))`)
		if err := storage.InitSchema(context.Background(), db.Writer); err == nil {
			t.Fatal("former client table was accepted")
		}
		if queryInt(t, db.Reader, "SELECT count(*) FROM clients WHERE id=42 AND token_hash=zeroblob(32)") != 1 ||
			queryInt(t, db.Reader, "SELECT count(*) FROM sqlite_schema WHERE name IN ('client_writers','registration_requests','schema_migrations')") != 0 {
			t.Fatal("failed initialization touched the old schema or data")
		}
	})

	// 含旧 cpa_uuid 列的 v1.0.0 之前 clients 表（无论是否含 server_id）必须被拒绝并完整回滚。
	t.Run("legacy cpa_uuid clients table", func(t *testing.T) {
		db := openDatabase(t, filepath.Join(t.TempDir(), "legacy-cpa-uuid.db"))
		execSQL(t, db.Writer, `CREATE TABLE clients(
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			github_id INTEGER NOT NULL,
			cpa_uuid TEXT NOT NULL,
			display_name TEXT NOT NULL,
			avatar_id INTEGER NOT NULL,
			disabled INTEGER NOT NULL DEFAULT 0,
			created_at_ms INTEGER NOT NULL,
			ranking_hidden INTEGER NOT NULL DEFAULT 0,
			withdrawn INTEGER NOT NULL DEFAULT 0
		);
		INSERT INTO clients(id,github_id,cpa_uuid,display_name,avatar_id,created_at_ms)
			VALUES(7,100,'550e8400-e29b-41d4-a716-446655440000','legacy',1,456)`)
		if err := storage.InitSchema(context.Background(), db.Writer); err == nil {
			t.Fatal("legacy cpa_uuid client table was accepted")
		}
		if queryInt(t, db.Reader, "SELECT count(*) FROM clients WHERE id=7 AND github_id=100 AND cpa_uuid='550e8400-e29b-41d4-a716-446655440000' AND display_name='legacy' AND created_at_ms=456") != 1 ||
			queryInt(t, db.Reader, "SELECT count(*) FROM sqlite_schema WHERE name IN ('client_writers','registration_requests','clients_github_server_id','schema_migrations')") != 0 {
			t.Fatal("failed initialization touched the legacy cpa_uuid schema or data")
		}
	})
}

func TestV100SchemaUpgradesToCurrentViaMigration1(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "v1-0-0.db")
	db := openDatabase(t, path)

	// 构造真实 v1.0.0 数据库（无 schema_migrations 表，clients 与 registration_requests 均无 avatar_url 列）。
	execSQL(t, db.Writer, `
	CREATE TABLE clients (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		github_id INTEGER NOT NULL CHECK (typeof(github_id) = 'integer' AND github_id > 0),
		server_id TEXT NOT NULL CHECK (length(server_id) = 36),
		display_name TEXT NOT NULL,
		avatar_id INTEGER NOT NULL CHECK (avatar_id > 0),
		disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1)),
		created_at_ms INTEGER NOT NULL,
		ranking_hidden INTEGER NOT NULL DEFAULT 0 CHECK (ranking_hidden IN (0, 1)),
		withdrawn INTEGER NOT NULL DEFAULT 0 CHECK (withdrawn IN (0, 1))
	);
	CREATE UNIQUE INDEX clients_github_server_id ON clients(github_id, server_id);
	CREATE INDEX clients_ranking_hidden_id ON clients(ranking_hidden, id);
	CREATE TABLE client_writers (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		client_id INTEGER NOT NULL REFERENCES clients(id),
		token_hash BLOB NOT NULL UNIQUE CHECK (typeof(token_hash) = 'blob' AND length(token_hash) = 32),
		UNIQUE (id, client_id)
	);
	CREATE TABLE registration_requests (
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
		client_id INTEGER REFERENCES clients(id)
	) WITHOUT ROWID;
	CREATE INDEX registration_requests_expiry ON registration_requests(expires_at_ms);
	CREATE TABLE models (
		id INTEGER PRIMARY KEY AUTOINCREMENT CHECK (id > 0),
		model_name TEXT NOT NULL UNIQUE
	);
	CREATE TABLE report_window (
		id INTEGER PRIMARY KEY CHECK (id = 1),
		closed_before_day TEXT NOT NULL
	);
	CREATE TABLE daily_reports (
		day TEXT NOT NULL,
		client_id INTEGER NOT NULL REFERENCES clients(id),
		received_at_ms INTEGER NOT NULL,
		PRIMARY KEY (day, client_id)
	) WITHOUT ROWID;
	CREATE TABLE daily_writer_versions (
		day TEXT NOT NULL,
		writer_id INTEGER NOT NULL,
		client_id INTEGER NOT NULL,
		revision INTEGER NOT NULL CHECK (revision >= 0),
		digest BLOB NOT NULL CHECK (typeof(digest) = 'blob' AND length(digest) = 32),
		PRIMARY KEY (day, writer_id),
		FOREIGN KEY (writer_id, client_id) REFERENCES client_writers(id, client_id),
		FOREIGN KEY (day, client_id) REFERENCES daily_reports(day, client_id) ON DELETE CASCADE
	) WITHOUT ROWID;
	CREATE INDEX daily_writer_versions_client ON daily_writer_versions(day, client_id);
	CREATE TABLE daily_stats (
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
	CREATE INDEX daily_stats_totals ON daily_stats(day, client_id) WHERE model_id=0;
	CREATE TABLE period_stats (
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
	CREATE TABLE admin_accounts (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		username TEXT NOT NULL UNIQUE,
		password_hash BLOB NOT NULL,
		created_at_ms INTEGER NOT NULL
	);
	INSERT INTO clients(id,github_id,server_id,display_name,avatar_id,disabled,created_at_ms,ranking_hidden,withdrawn)
		VALUES(7,100,'550e8400-e29b-41d4-a716-446655440000','v1-user',12,0,456,1,0);
	INSERT INTO client_writers(id,client_id,token_hash) VALUES(3,7,zeroblob(32));
	INSERT INTO registration_requests(id,token_hash,server_id,return_to,avatar_id,expires_at_ms,stage,github_id,display_name)
		VALUES('req-v1',zeroblob(32),'550e8400-e29b-41d4-a716-446655440000','',12,999999,'approved',100,'v1-user');
	INSERT INTO models(id,model_name) VALUES(1,'claude-fable-5');
	INSERT INTO report_window(id,closed_before_day) VALUES(1,'2026-11-29');
	INSERT INTO daily_reports(day,client_id,received_at_ms) VALUES('2026-11-30',7,789);
	INSERT INTO daily_writer_versions(day,writer_id,client_id,revision,digest) VALUES('2026-11-30',3,7,2,zeroblob(32));
	INSERT INTO daily_stats VALUES('2026-11-30',7,0,500,300,200,100,0,0,5,5,50,5,250,5);
	INSERT INTO period_stats VALUES('all','0001-01-01',0,7,1000,600,400,200,0,0,10,10,100,10,500,10);
	INSERT INTO admin_accounts(id,username,password_hash,created_at_ms) VALUES(1,'mod',x'68617368',111)`)

	if err := storage.InitSchema(ctx, db.Writer); err != nil {
		t.Fatalf("upgrade v1.0.0 database failed: %v", err)
	}
	if queryInt(t, db.Reader, "SELECT count(*) FROM schema_migrations WHERE version=1") != 1 ||
		queryInt(t, db.Reader, "SELECT count(*) FROM schema_migrations") != 1 {
		t.Fatal("migration version 1 was not recorded")
	}
	if queryInt(t, db.Reader, "SELECT count(*) FROM clients WHERE id=7 AND github_id=100 AND display_name='v1-user' AND avatar_id=12 AND avatar_url='' AND ranking_hidden=1 AND created_at_ms=456") != 1 {
		t.Fatal("upgraded v1.0.0 seat data or default avatar_url mismatch")
	}
	if queryInt(t, db.Reader, "SELECT count(*) FROM registration_requests WHERE id='req-v1' AND stage='approved' AND avatar_url IS NULL") != 1 {
		t.Fatal("upgraded v1.0.0 registration_requests row mismatch")
	}
	if queryInt(t, db.Reader, "SELECT total_tokens FROM daily_stats WHERE day='2026-11-30' AND client_id=7 AND model_id=0") != 500 ||
		queryInt(t, db.Reader, "SELECT total_tokens FROM period_stats WHERE kind='all' AND client_id=7 AND model_id=0") != 1000 ||
		queryInt(t, db.Reader, "SELECT count(*) FROM admin_accounts WHERE username='mod'") != 1 {
		t.Fatal("upgraded v1.0.0 historical stats or admin accounts changed")
	}

	// 升级后的表仍须强制执行 avatar_url 的白名单 CHECK 约束，并允许合法更新。
	if _, err := db.Writer.Exec(`UPDATE clients SET avatar_url='http://avatars.githubusercontent.com/u/100?v=4' WHERE id=7`); err == nil {
		t.Fatal("migrated clients table accepted non-HTTPS avatar_url")
	}
	if _, err := db.Writer.Exec(`UPDATE registration_requests SET avatar_url='https://evil.example/a.png' WHERE id='req-v1'`); err == nil {
		t.Fatal("migrated registration_requests table accepted untrusted avatar_url")
	}
	const validURL = "https://avatars.githubusercontent.com/u/100?v=4"
	execSQL(t, db.Writer, `UPDATE clients SET avatar_url='`+validURL+`' WHERE id=7`)
	execSQL(t, db.Writer, `UPDATE registration_requests SET avatar_url='`+validURL+`' WHERE id='req-v1'`)

	// 重新打开并再次执行 InitSchema 应幂等跳过已记录的迁移版本 1。
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	db = openDatabase(t, path)
	if err := storage.InitSchema(ctx, db.Writer); err != nil {
		t.Fatalf("reopen upgraded database failed: %v", err)
	}
	if queryInt(t, db.Reader, "SELECT count(*) FROM clients WHERE id=7 AND avatar_url='"+validURL+"'") != 1 ||
		queryInt(t, db.Reader, "SELECT count(*) FROM schema_migrations") != 1 {
		t.Fatal("reopen altered upgraded avatar_url or migration ledger")
	}

	// 已含 avatar_url 列但尚无 schema_migrations 账本的过渡库可幂等纳管至版本 1，且保留已有头像值。
	preLedgerPath := filepath.Join(t.TempDir(), "pre-ledger-avatar-url.db")
	preLedgerDB := openDatabase(t, preLedgerPath)
	if err := storage.InitSchema(ctx, preLedgerDB.Writer); err != nil {
		t.Fatal(err)
	}
	execSQL(t, preLedgerDB.Writer, `INSERT INTO clients(id,github_id,server_id,display_name,avatar_id,avatar_url,created_at_ms)
		VALUES(9,200,'550e8400-e29b-41d4-a716-446655440000','adopted',1,'`+validURL+`',999);
		DROP TABLE schema_migrations`)
	if err := storage.InitSchema(ctx, preLedgerDB.Writer); err != nil {
		t.Fatalf("adopt pre-ledger avatar_url schema failed: %v", err)
	}
	if queryInt(t, preLedgerDB.Reader, "SELECT count(*) FROM schema_migrations WHERE version=1") != 1 ||
		queryInt(t, preLedgerDB.Reader, "SELECT count(*) FROM clients WHERE id=9 AND avatar_url='"+validURL+"'") != 1 {
		t.Fatal("adopted database lost avatar_url or failed to record version 1")
	}
}

func TestClientSchemaEnforcesCredentialAndStateShape(t *testing.T) {
	db := openDatabase(t, filepath.Join(t.TempDir(), "ranking.db"))
	if err := storage.InitSchema(context.Background(), db.Writer); err != nil {
		t.Fatal(err)
	}
	const insert = `INSERT INTO clients(github_id,server_id,display_name,avatar_id,avatar_url,disabled,withdrawn,created_at_ms) VALUES(?,?,'test',1,?,?,?,0)`
	const serverID = "550e8400-e29b-41d4-a716-446655440000"
	const validAvatarURL = "https://avatars.githubusercontent.com/u/42?v=4"
	if _, err := db.Writer.Exec(insert, 42, serverID, validAvatarURL, 0, 0); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]any{
		{42, serverID, "", 0, 0},
		{0, serverID, "", 0, 0},
		{"nonnumeric", serverID, "", 0, 0},
		{43, "bad", "", 0, 0},
		{43, serverID, "", 2, 0},
		{43, serverID, "", 0, 2},
		{43, serverID, "http://avatars.githubusercontent.com/u/43?v=4", 0, 0},
		{43, serverID, "https://evil.example/u/43.png", 0, 0},
		{43, serverID, "https://avatars.githubusercontent.com/", 0, 0},
		{43, serverID, 123, 0, 0},
	} {
		if _, err := db.Writer.Exec(insert, args...); err == nil {
			t.Fatalf("invalid or duplicate seat persisted: %#v", args)
		}
	}
	for _, hash := range []any{nil, []byte{1}, "01234567890123456789012345678901"} {
		if _, err := db.Writer.Exec("INSERT INTO client_writers(client_id,token_hash) VALUES(1,?)", hash); err == nil {
			t.Fatal("invalid credential persisted")
		}
	}
	if queryInt(t, db.Reader, "SELECT COUNT(*) FROM clients") != 1 || queryInt(t, db.Reader, "SELECT COUNT(*) FROM client_writers") != 0 {
		t.Fatal("failed inserts left rows")
	}
	const insertReq = `INSERT INTO registration_requests(id,token_hash,server_id,return_to,avatar_id,avatar_url,expires_at_ms,stage) VALUES(?,?,?,?,?,?,1,'pending')`
	hash := make([]byte, 32)
	if _, err := db.Writer.Exec(insertReq, "valid-req", hash, serverID, "https://app.example/cb", 42, validAvatarURL); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer.Exec(insertReq, "null-avatar-req", hash, serverID, "", nil, nil); err != nil {
		t.Fatal(err)
	}
	for _, avatar := range []any{0, -1, "nonnumeric", 1.5} {
		if _, err := db.Writer.Exec(insertReq, "bad-req", hash, serverID, "https://app.example/cb", avatar, nil); err == nil {
			t.Fatalf("invalid registration_requests.avatar_id %#v persisted", avatar)
		}
	}
	for _, avatarURL := range []any{"http://avatars.githubusercontent.com/u/1", "https://evil.example/a.png", "https://avatars.githubusercontent.com/", 123} {
		if _, err := db.Writer.Exec(insertReq, "bad-url-req", hash, serverID, "https://app.example/cb", 1, avatarURL); err == nil {
			t.Fatalf("invalid registration_requests.avatar_url %#v persisted", avatarURL)
		}
	}
	if queryInt(t, db.Reader, "SELECT COUNT(*) FROM registration_requests") != 2 {
		t.Fatal("failed registration_requests inserts left rows")
	}
}
