package test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"cpa-usage-ranking/internal/admin"
	"cpa-usage-ranking/internal/auth"
	"cpa-usage-ranking/internal/avatars"
	"cpa-usage-ranking/internal/cache"
	"cpa-usage-ranking/internal/clients"
	"cpa-usage-ranking/internal/httpserver"
	"cpa-usage-ranking/internal/leaderboard"
	"cpa-usage-ranking/internal/models"
	"cpa-usage-ranking/internal/readiness"
	"cpa-usage-ranking/internal/reports"
	"cpa-usage-ranking/internal/statistics"
	"cpa-usage-ranking/internal/storage"
)

const (
	lifecycleFirst      = `{"schema_version":1,"revision":"1","items":[{"model":"alpha","total_tokens":"80","input_tokens":"60","output_tokens":"20","cache_read_tokens":"20","cache_write_tokens":"0","reasoning_tokens":"0","request_count":"2","success_count":"2","ttft_avg_ms":100,"ttft_samples":"2","latency_avg_ms":null,"latency_samples":"0"},{"model":"beta","total_tokens":"40","input_tokens":"30","output_tokens":"10","cache_read_tokens":"10","cache_write_tokens":"0","reasoning_tokens":"0","request_count":"1","success_count":"0","ttft_avg_ms":null,"ttft_samples":"0","latency_avg_ms":null,"latency_samples":"0"}]}`
	lifecycleCorrection = `{"schema_version":1,"revision":"2","items":[{"model":"alpha","total_tokens":"60","input_tokens":"40","output_tokens":"20","cache_read_tokens":"10","cache_write_tokens":"0","reasoning_tokens":"0","request_count":"2","success_count":"1","ttft_avg_ms":100,"ttft_samples":"2","latency_avg_ms":null,"latency_samples":"0"}]}`
	lifecycleNext       = `{"schema_version":1,"revision":"1","items":[{"model":"alpha","total_tokens":"40","input_tokens":"30","output_tokens":"10","cache_read_tokens":"15","cache_write_tokens":"0","reasoning_tokens":"0","request_count":"2","success_count":"2","ttft_avg_ms":50,"ttft_samples":"2","latency_avg_ms":null,"latency_samples":"0"}]}`
	lifecycleOtherFirst = `{"schema_version":1,"revision":"1","items":[{"model":"beta","total_tokens":"25","input_tokens":"20","output_tokens":"5","cache_read_tokens":"0","cache_write_tokens":"0","reasoning_tokens":"0","request_count":"1","success_count":"1","ttft_avg_ms":null,"ttft_samples":"0","latency_avg_ms":null,"latency_samples":"0"}]}`
	lifecycleOtherNext  = `{"schema_version":1,"revision":"1","items":[{"model":"beta","total_tokens":"10","input_tokens":"10","output_tokens":"0","cache_read_tokens":"0","cache_write_tokens":"0","reasoning_tokens":"0","request_count":"1","success_count":"1","ttft_avg_ms":null,"ttft_samples":"0","latency_avg_ms":null,"latency_samples":"0"}]}`
)

type lifecycleRuntime struct {
	*reportFixture
	cache       *cache.Cache
	cacheCancel context.CancelFunc
	cacheDone   <-chan error
	closed      bool
}

// 每次启动重新打开同一文件并组装真实组件；清理顺序与服务关停一致。
func startLifecycle(t *testing.T, dbPath, catalogPath string, clock *atomic.Int64, registrationEnabled bool) *lifecycleRuntime {
	t.Helper()
	f := &lifecycleRuntime{reportFixture: &reportFixture{registrationFixture: &registrationFixture{}}}
	t.Cleanup(func() { f.close(t) })
	ctx := context.Background()
	now := func() time.Time { return time.Unix(0, clock.Load()).UTC() }
	var err error
	f.db, err = storage.Open(ctx, dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := storage.InitSchema(ctx, f.db.Writer); err != nil {
		t.Fatal(err)
	}
	if err := reports.AdvanceWindow(ctx, f.db.Writer, now()); err != nil {
		t.Fatal(err)
	}
	catalog, err := models.Load(catalogPath)
	if err != nil {
		t.Fatal(err)
	}
	registry, err := models.Register(ctx, f.db.Writer, catalog)
	if err != nil {
		t.Fatal(err)
	}
	f.repo = clients.NewRepository(f.db)
	avatarFiles := avatars.BuiltinFS()
	avatarCatalog, err := avatars.Load(avatarFiles)
	if err != nil {
		t.Fatal(err)
	}
	settings := defaultRegistrationSettings()
	settings.service.Enabled = registrationEnabled
	settings.service.Now = now
	f.store = reports.NewStore(f.db.Writer, registry, now)
	f.writer, err = reports.NewWriter(f.store, reports.DefaultWriterOptions())
	if err != nil {
		t.Fatal(err)
	}
	limits := generousReportLimits()
	admission, err := reports.NewAdmission(limits, now)
	if err != nil {
		t.Fatal(err)
	}
	reader, err := statistics.NewReader(f.db.Reader, statistics.DefaultMaxCandidates, statistics.DefaultReadTimeout)
	if err != nil {
		t.Fatal(err)
	}
	options := cache.DefaultOptions()
	options.Interval, options.Now = 25*time.Millisecond, now
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	f.cache, err = cache.New(reader, leaderboard.ItemsWithModels(func() *models.Registry { return registry }), options, logger)
	if err != nil {
		t.Fatal(err)
	}
	ready := readiness.New(f.db, registry, avatarCatalog, f.cache)
	f.router = httpserver.NewRouterWithReadiness(logger, ready.Ready)
	if err := f.router.SetTrustedProxies(nil); err != nil {
		t.Fatal(err)
	}
	f.mountRegistration(t, settings, avatarCatalog)
	httpserver.MountWithdraw(f.router, f.repo, f.cache.RequestRefresh)
	if err := httpserver.MountReports(f.router, auth.NewAuthenticator(f.repo), admission, f.writer, int64(limits.MaxBodyBytes)); err != nil {
		t.Fatal(err)
	}
	publicRead, err := httpserver.NewPublicRead(httpserver.DefaultPublicReadOptions())
	if err != nil {
		t.Fatal(err)
	}
	if err := httpserver.MountLeaderboards(f.router, f.cache, publicRead); err != nil {
		t.Fatal(err)
	}
	f.server = httptest.NewServer(f.router)
	f.server.Client().Timeout = 5 * time.Second
	if status := f.status(t, "/readyz"); status != http.StatusServiceUnavailable {
		t.Fatalf("readiness before cache: %d", status)
	}
	if status := f.status(t, "/v1/leaderboards/usage/all"); status != http.StatusServiceUnavailable {
		t.Fatalf("leaderboard before cache: %d", status)
	}
	worker, cancel := context.WithCancel(ctx)
	done := make(chan error, 1)
	f.cacheCancel, f.cacheDone = cancel, done
	go func() { done <- f.cache.Run(worker) }()
	f.waitRound(t, now())
	if status := f.status(t, "/readyz"); status != http.StatusOK {
		t.Fatalf("readiness after cache: %d", status)
	}
	return f
}

func (f *lifecycleRuntime) close(t *testing.T) {
	t.Helper()
	if f.closed {
		return
	}
	f.closed = true
	if f.server != nil {
		f.server.Close()
	}
	if f.cacheCancel != nil {
		f.cacheCancel()
		select {
		case err := <-f.cacheDone:
			if !errors.Is(err, context.Canceled) {
				t.Errorf("cache shutdown: %v", err)
			}
		case <-time.After(5 * time.Second):
			t.Error("cache shutdown timed out")
		}
	}
	if f.writer != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		if err := f.writer.Close(ctx); err != nil {
			t.Errorf("writer shutdown: %v", err)
		}
		cancel()
	}
	if f.db != nil {
		if err := f.db.Close(); err != nil {
			t.Errorf("database shutdown: %v", err)
		}
		if f.db.Reader.Ping() == nil || f.db.Writer.Ping() == nil {
			t.Error("database connections remained open")
		}
	}
}

func (f *lifecycleRuntime) status(t *testing.T, path string) int {
	t.Helper()
	response, err := f.server.Client().Get(f.server.URL + path)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	return response.StatusCode
}

// 等待计时器正常发布指定时钟的一整轮，而不是以睡眠时间推测构建已完成。
func (f *lifecycleRuntime) waitRound(t *testing.T, when time.Time) {
	t.Helper()
	deadline := time.NewTimer(5 * time.Second)
	ticker := time.NewTicker(5 * time.Millisecond)
	defer deadline.Stop()
	defer ticker.Stop()
	for {
		snapshot, err := f.cache.Current()
		complete := err == nil && snapshot.Len() == 6
		for _, id := range []string{"today", "yesterday", "week", "month", "year", "all"} {
			item, ok := snapshot.Get(id)
			complete = complete && ok && item.GeneratedAt == when.Format(time.RFC3339Nano)
		}
		if complete {
			return
		}
		select {
		case <-deadline.C:
			t.Fatalf("cache did not publish round at %s", when)
		case <-ticker.C:
		}
	}
}

type lifecycleVersion struct {
	revision, received int64
	digest             []byte
}

func (f *lifecycleRuntime) version(t *testing.T, day string, id int64) lifecycleVersion {
	t.Helper()
	var v lifecycleVersion
	if err := f.db.Reader.QueryRow(`SELECT revision,received_at_ms,digest FROM daily_writer_versions JOIN daily_reports USING(day,client_id) WHERE day=? AND client_id=?`, day, id).Scan(&v.revision, &v.received, &v.digest); err != nil {
		t.Fatal(err)
	}
	return v
}

func (f *lifecycleRuntime) scalar(t *testing.T, query string, args ...any) int64 {
	t.Helper()
	var value int64
	if err := f.db.Reader.QueryRow(query, args...).Scan(&value); err != nil {
		t.Fatal(err)
	}
	return value
}

func (f *lifecycleRuntime) finalize(t *testing.T, day string, id int64, want bool) {
	t.Helper()
	var finalized bool
	result, err := f.writer.EnqueueMaintenance(context.Background(), func(ctx context.Context) error {
		var err error
		finalized, err = reports.Finalize(ctx, f.db.Writer, day, id)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-result:
		if err != nil || finalized != want {
			t.Fatalf("finalize %s client %d: %v, %v; want %v", day, id, finalized, err, want)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("settlement timed out")
	}
}

type lifecycleBoard struct {
	Board       string              `json:"board"`
	Period      string              `json:"period"`
	Start       string              `json:"start"`
	End         *string             `json:"end"`
	GeneratedAt string              `json:"generated_at"`
	Entries     []leaderboard.Entry `json:"entries"`
}

func (f *lifecycleRuntime) readBoard(t *testing.T, board, period string) lifecycleBoard {
	t.Helper()
	response, err := f.server.Client().Get(f.server.URL + "/v1/leaderboards/" + board + "/" + period)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	var got lifecycleBoard
	if err := json.NewDecoder(response.Body).Decode(&got); err != nil {
		t.Fatal(err)
	}
	if response.StatusCode != http.StatusOK || got.Board != board || got.Period != period {
		t.Fatalf("%s/%s: status=%d %+v", board, period, response.StatusCode, got)
	}
	return got
}

func (f *lifecycleRuntime) assertBoard(t *testing.T, board, period, start, end string, when time.Time, entries []leaderboard.Entry) {
	t.Helper()
	got := f.readBoard(t, board, period)
	if got.Start != start || got.GeneratedAt != when.Format(time.RFC3339Nano) || (end == "" && got.End != nil) || (end != "" && (got.End == nil || *got.End != end)) || !reflect.DeepEqual(got.Entries, entries) {
		t.Fatalf("%s/%s: got=%+v want start=%s end=%s generated=%s entries=%+v", board, period, got, start, end, when, entries)
	}
}

func lifecycleEntry(rank int, identity publicIdentity, metric string) leaderboard.Entry {
	var avatarURL *string
	if identity.HasAvatarURL {
		url := identity.AvatarURL
		avatarURL = &url
	}
	return leaderboard.Entry{Rank: rank, ClientID: strconv.FormatInt(identity.ID, 10), DisplayName: identity.Name, AvatarID: strconv.FormatInt(identity.AvatarID, 10), AvatarURL: avatarURL, ReportingClients: []string{}, Metric: metric}
}

func (f *lifecycleRuntime) assertCombined(t *testing.T, when time.Time, alice, bob publicIdentity) {
	t.Helper()
	// 两日来源分别为 Alice 60+40、Bob 25+10；总计行和模型明细不相加。
	usage := []leaderboard.Entry{lifecycleEntry(1, alice, "100"), lifecycleEntry(2, bob, "35")}
	for _, period := range []struct{ id, start, end string }{
		{"year", "2026-01-01", "2027-01-01"}, {"all", "0001-01-01", ""},
	} {
		f.assertBoard(t, "usage", period.id, period.start, period.end, when, usage)
	}
	f.assertBoard(t, "usage", "week", "2026-10-26", "2026-11-02", when, []leaderboard.Entry{})
	f.assertBoard(t, "usage", "month", "2026-10-01", "2026-11-01", when, []leaderboard.Entry{})
	f.assertBoard(t, "usage", "today", "2026-11-04", "2026-11-05", when, []leaderboard.Entry{})
	f.assertBoard(t, "usage", "yesterday", "2026-11-03", "2026-11-04", when, []leaderboard.Entry{lifecycleEntry(1, alice, "40"), lifecycleEntry(2, bob, "10")})
	// Alice 的缓存命中为 25/70，TTFT 为 (2*100+2*50)/4；Bob 无 TTFT 样本。
	f.assertBoard(t, "cache", "all", "0001-01-01", "", when, []leaderboard.Entry{lifecycleEntry(1, alice, "35.71"), lifecycleEntry(2, bob, "0.00")})
	f.assertBoard(t, "ttft", "all", "0001-01-01", "", when, []leaderboard.Entry{lifecycleEntry(1, alice, "75.00")})
	// 极小样本（100/35 tokens，4/2 次请求）在 FCIS 成熟度门控与周期锚点下得分为 0.00，分榜与明细保持精确原始口径。
	a, b := lifecycleEntry(1, alice, "0.00"), lifecycleEntry(1, bob, "0.00")
	cacheAlice, cacheBob, ttftAlice := "35.71", "0.00", "75.00"
	a.Details = &leaderboard.OverallDetails{TotalTokens: "100", RequestCount: "4", SuccessRate: "75.00", CacheReadRate: &cacheAlice, TTFTMeanMS: &ttftAlice}
	b.Details = &leaderboard.OverallDetails{TotalTokens: "35", RequestCount: "2", SuccessRate: "100.00", CacheReadRate: &cacheBob}
	f.assertBoard(t, "overall", "all", "0001-01-01", "", when, []leaderboard.Entry{a, b})
}

func TestReportingClientsShareOneSeatWithoutSummingUsage(t *testing.T) {
	dir := t.TempDir()
	catalogPath := filepath.Join(dir, "models.json")
	if err := os.WriteFile(catalogPath, []byte(`{"currency":"USD","price_unit":"per_million_tokens","models":[{"model_name":"alpha","alias":[],"prices":{}}]}`), 0600); err != nil {
		t.Fatal(err)
	}
	var clock atomic.Int64
	when := time.Date(2026, 11, 2, 12, 0, 0, 0, time.UTC)
	clock.Store(when.UnixNano())
	f := startLifecycle(t, filepath.Join(dir, "reporting-clients.db"), catalogPath, &clock, true)
	const day = "2026-11-02"
	a, b, c, legacy := testSecret(1), testSecret(2), testSecret(3), testSecret(4)
	alice := f.register(t, a, 1, "Alice")
	if second, third := f.register(t, b, 1, "Alice"), f.register(t, c, 1, "Alice"); second.ID != alice.ID || third.ID != alice.ID {
		t.Fatal("panels using the same GitHub identity and CPA instance did not share a seat")
	}
	bob := f.register(t, legacy, 2, "Bob")
	withClient := func(report, client string) string {
		return `{"reporting_client":` + strconv.Quote(client) + `,` + report[1:]
	}
	expectRevision(t, f.report(t, day, a, withClient(reportJSON, "oh-my-cpa"), nil), 200, "1")
	expectRevision(t, f.report(t, day, b, withClient(reportJSON, "cpa-usage-keeper"), nil), 200, "1")
	expectRevision(t, f.report(t, day, c, withClient(reportJSON, "cpa-usage-keeper"), nil), 200, "1")
	requireHTTPError(t, f.report(t, day, a, withClient(lifecycleCorrection, "https://private.test"), nil), 422, "invalid_report")
	expectRevision(t, f.report(t, day, a, withClient(reportJSON, "other-client"), nil), 200, "1")
	expectRevision(t, f.report(t, day, a, lifecycleCorrection, nil), 200, "2")
	expectRevision(t, f.report(t, day, b, withClient(reportJSON, "other-client"), nil), 200, "1")
	expectRevision(t, f.report(t, day, legacy, reportJSON, nil), 200, "1")
	when = when.Add(time.Second)
	clock.Store(when.UnixNano())
	f.waitRound(t, when)
	entry := lifecycleEntry(1, alice, "60")
	entry.ReportingClients = []string{"cpa-usage-keeper", "oh-my-cpa"}
	f.assertBoard(t, "usage", "today", day, "2026-11-03", when, []leaderboard.Entry{entry, lifecycleEntry(2, bob, "10")})
}

func TestCompleteIngestionLifecycle(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	dbPath, catalogPath := filepath.Join(dir, "lifecycle.db"), filepath.Join(dir, "models.json")
	if err := os.WriteFile(catalogPath, []byte(`{"currency":"USD","price_unit":"per_million_tokens","models":[{"model_name":"alpha","alias":[],"prices":{}},{"model_name":"beta","alias":[],"prices":{}}]}`), 0600); err != nil {
		t.Fatal(err)
	}
	var clock atomic.Int64
	setTime := func(when time.Time) { clock.Store(when.UnixNano()) }
	firstDay := time.Date(2026, 11, 2, 12, 0, 0, 0, time.UTC)
	setTime(firstDay)
	f := startLifecycle(t, dbPath, catalogPath, &clock, true)
	f.assertBoard(t, "usage", "today", "2026-11-02", "2026-11-03", firstDay, []leaderboard.Entry{})
	aSecret, bSecret := testSecret(1), testSecret(2)
	alice := f.register(t, aSecret, 1, "Alice")
	bob := f.register(t, bSecret, 2, "Bob")
	if err := f.repo.UpdateProfile(ctx, bob.ID, "Bob", 2); err != nil {
		t.Fatal(err)
	}
	bob.AvatarID = 2
	if alice.ID == bob.ID || alice.Name != "Alice" || alice.AvatarID != 1 || bob.Name != "Bob" {
		t.Fatalf("registration: %+v %+v", alice, bob)
	}
	expectRevision(t, f.report(t, "2026-11-02", aSecret, lifecycleFirst, nil), 200, "1")
	expectRevision(t, f.report(t, "2026-11-02", bSecret, lifecycleOtherFirst, nil), 200, "1")
	original := f.version(t, "2026-11-02", alice.ID)
	if got := f.scalar(t, `SELECT count(*) FROM daily_stats WHERE day=? AND client_id=?`, "2026-11-02", alice.ID); got != 3 {
		t.Fatalf("initial total and two details: %d", got)
	}
	firstRound := firstDay.Add(time.Second)
	setTime(firstRound)
	f.waitRound(t, firstRound)
	f.assertBoard(t, "usage", "today", "2026-11-02", "2026-11-03", firstRound, []leaderboard.Entry{lifecycleEntry(1, alice, "120"), lifecycleEntry(2, bob, "25")})
	expectRevision(t, f.report(t, "2026-11-02", aSecret, lifecycleFirst, nil), 200, "1")
	if got := f.version(t, "2026-11-02", alice.ID); !reflect.DeepEqual(got, original) {
		t.Fatalf("identical retry changed version: %+v != %+v", got, original)
	}
	expectRevision(t, f.report(t, "2026-11-02", aSecret, lifecycleCorrection, nil), 200, "2")
	expectRevision(t, f.report(t, "2026-11-02", aSecret, lifecycleFirst, nil), 409, "2")
	conflicting := strings.Replace(lifecycleCorrection, `"total_tokens":"60"`, `"total_tokens":"61"`, 1)
	expectRevision(t, f.report(t, "2026-11-02", aSecret, conflicting, nil), 409, "2")
	corrected := f.version(t, "2026-11-02", alice.ID)
	if corrected.revision != 2 || corrected.received == original.received || f.scalar(t, `SELECT count(*) FROM daily_stats WHERE day=? AND client_id=?`, "2026-11-02", alice.ID) != 2 || f.scalar(t, `SELECT total_tokens FROM daily_stats WHERE day=? AND client_id=? AND model_id=0`, "2026-11-02", alice.ID) != 60 || f.scalar(t, `SELECT total_tokens FROM daily_stats WHERE day=? AND client_id=? AND model_id<>0`, "2026-11-02", alice.ID) != 60 {
		t.Fatal("correction did not replace total and remove the omitted model")
	}
	correctedRound := firstDay.Add(2 * time.Second)
	setTime(correctedRound)
	expectRevision(t, f.report(t, "2026-11-02", aSecret, lifecycleCorrection, nil), 200, "2")
	if got := f.version(t, "2026-11-02", alice.ID); !reflect.DeepEqual(got, corrected) {
		t.Fatal("correction retry changed committed metadata")
	}
	f.waitRound(t, correctedRound)
	f.assertBoard(t, "usage", "today", "2026-11-02", "2026-11-03", correctedRound, []leaderboard.Entry{lifecycleEntry(1, alice, "60"), lifecycleEntry(2, bob, "25")})

	secondDay := time.Date(2026, 11, 3, 12, 0, 0, 0, time.UTC)
	setTime(secondDay)
	expectRevision(t, f.report(t, "2026-11-03", aSecret, lifecycleNext, nil), 200, "1")
	expectRevision(t, f.report(t, "2026-11-03", bSecret, lifecycleOtherNext, nil), 200, "1")
	nextVersion := f.version(t, "2026-11-03", alice.ID)
	f.finalize(t, "2026-11-02", alice.ID, false)
	if got := f.scalar(t, `SELECT count(*) FROM daily_reports`); got != 4 {
		t.Fatalf("pending report count: %d", got)
	}
	f.close(t)

	// 不重新注册，直接用原凭据重试未结数据；新身份注册已关闭。
	f = startLifecycle(t, dbPath, catalogPath, &clock, false)
	f.assertBoard(t, "usage", "today", "2026-11-03", "2026-11-04", secondDay, []leaderboard.Entry{lifecycleEntry(1, alice, "40"), lifecycleEntry(2, bob, "10")})
	f.assertBoard(t, "usage", "yesterday", "2026-11-02", "2026-11-03", secondDay, []leaderboard.Entry{lifecycleEntry(1, alice, "60"), lifecycleEntry(2, bob, "25")})
	expectRevision(t, f.report(t, "2026-11-02", aSecret, lifecycleCorrection, nil), 200, "2")
	expectRevision(t, f.report(t, "2026-11-03", bSecret, lifecycleOtherNext, nil), 200, "1")
	requireHTTPError(t, f.report(t, "2026-11-03", testSecret(3), lifecycleNext, nil), 401, "invalid_credential")
	if got := f.version(t, "2026-11-02", alice.ID); !reflect.DeepEqual(got, corrected) || f.scalar(t, `SELECT count(*) FROM clients`) != 2 {
		t.Fatal("restart or retry changed identity or pending version")
	}

	settlementTime := time.Date(2026, 11, 4, 12, 0, 0, 0, time.UTC)
	setTime(settlementTime)
	if err := reports.AdvanceWindow(ctx, f.db.Writer, settlementTime); err != nil {
		t.Fatal(err)
	}
	f.waitRound(t, settlementTime)
	f.assertCombined(t, settlementTime, alice, bob)
	f.finalize(t, "2026-11-02", alice.ID, true)
	f.finalize(t, "2026-11-02", bob.ID, true)
	f.finalize(t, "2026-11-02", alice.ID, false)
	if f.scalar(t, `SELECT count(*) FROM daily_reports`) != 2 || f.scalar(t, `SELECT count(*) FROM daily_stats WHERE day='2026-11-02'`) != 0 {
		t.Fatal("settlement did not remove only the closed source")
	}
	for _, participant := range []struct {
		id           int64
		closed, open int64
	}{{alice.ID, 60, 40}, {bob.ID, 25, 10}} {
		if f.scalar(t, `SELECT total_tokens FROM daily_stats WHERE day='2026-11-03' AND client_id=? AND model_id=0`, participant.id) != participant.open {
			t.Fatal("pending source changed during settlement")
		}
		for _, period := range []struct{ kind, start string }{{"day", "2026-11-02"}, {"week", "2026-11-02"}, {"month", "2026-11-01"}, {"all", "0001-01-01"}} {
			if got := f.scalar(t, `SELECT total_tokens FROM period_stats WHERE kind=? AND start_day=? AND client_id=? AND model_id=0`, period.kind, period.start, participant.id); got != participant.closed {
				t.Fatalf("settled %s client %d: %d", period.kind, participant.id, got)
			}
		}
	}
	settledRound := settlementTime.Add(time.Second)
	setTime(settledRound)
	f.waitRound(t, settledRound)
	f.assertCombined(t, settledRound, alice, bob)
	f.close(t)

	// 已结和未结同时跨重启，仍用原凭据确认未结快照。
	f = startLifecycle(t, dbPath, catalogPath, &clock, false)
	finalRound := settlementTime.Add(2 * time.Second)
	setTime(finalRound)
	expectRevision(t, f.report(t, "2026-11-03", aSecret, lifecycleNext, nil), 200, "1")
	requireHTTPError(t, f.report(t, "2026-11-02", aSecret, lifecycleCorrection, nil), 410, "expired_day")
	if got := f.version(t, "2026-11-03", alice.ID); !reflect.DeepEqual(got, nextVersion) || f.scalar(t, `SELECT count(*) FROM clients`) != 2 {
		t.Fatal("settled restart changed pending version or identity")
	}
	f.waitRound(t, finalRound)
	f.assertCombined(t, finalRound, alice, bob)
}

func TestCompleteWeekAndMonthReadSettledAndPendingReports(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	catalogPath := filepath.Join(dir, "models.json")
	if err := os.WriteFile(catalogPath, []byte(`{"currency":"USD","price_unit":"per_million_tokens","models":[{"model_name":"alpha","alias":[],"prices":{}},{"model_name":"beta","alias":[],"prices":{}}]}`), 0600); err != nil {
		t.Fatal(err)
	}
	var clock atomic.Int64
	setTime := func(text string) time.Time {
		t.Helper()
		when, err := time.Parse(time.RFC3339, text)
		if err != nil {
			t.Fatal(err)
		}
		clock.Store(when.UnixNano())
		return when
	}
	setTime("2026-12-30T12:00:00Z")
	f := startLifecycle(t, filepath.Join(dir, "periods.db"), catalogPath, &clock, true)
	aSecret, bSecret := testSecret(11), testSecret(12)
	alice := f.register(t, aSecret, 1, "Alice")
	bob := f.register(t, bSecret, 2, "Bob")
	expectRevision(t, f.report(t, "2026-12-30", aSecret, lifecycleNext, nil), 200, "1")
	setTime("2026-12-31T12:00:00Z")
	expectRevision(t, f.report(t, "2026-12-31", bSecret, lifecycleOtherFirst, nil), 200, "1")
	setTime("2027-01-01T00:00:00Z")
	monthRevision := strings.Replace(lifecycleOtherFirst, `"revision":"1"`, `"revision":"2"`, 1)
	monthRevision = strings.Replace(monthRevision, `"total_tokens":"25"`, `"total_tokens":"30"`, 1)
	expectRevision(t, f.report(t, "2026-12-31", bSecret, monthRevision, nil), 200, "2")
	monthRound := setTime("2027-01-01T00:00:01Z")
	f.waitRound(t, monthRound)
	f.assertBoard(t, "usage", "month", "2026-12-01", "2027-01-01", monthRound,
		[]leaderboard.Entry{lifecycleEntry(1, alice, "40"), lifecycleEntry(2, bob, "30")})
	setTime("2027-01-04T00:00:00Z")
	expectRevision(t, f.report(t, "2027-01-03", aSecret, lifecycleCorrection, nil), 200, "2")
	expectRevision(t, f.report(t, "2027-01-04", bSecret, lifecycleFirst, nil), 200, "1")
	f.finalize(t, "2026-12-30", alice.ID, true)
	assertPeriods := func(when time.Time, weekAlice, ttft string) {
		t.Helper()
		f.assertBoard(t, "usage", "week", "2026-12-28", "2027-01-04", when,
			[]leaderboard.Entry{lifecycleEntry(1, alice, weekAlice), lifecycleEntry(2, bob, "30")})
		f.assertBoard(t, "usage", "month", "2026-12-01", "2027-01-01", when,
			[]leaderboard.Entry{lifecycleEntry(1, alice, "40"), lifecycleEntry(2, bob, "30")})
		f.assertBoard(t, "ttft", "week", "2026-12-28", "2027-01-04", when,
			[]leaderboard.Entry{lifecycleEntry(1, alice, ttft)})
	}
	round := setTime("2027-01-04T00:00:01Z")
	f.waitRound(t, round)
	assertPeriods(round, "100", "75.00")
	f.assertBoard(t, "usage", "today", "2027-01-04", "2027-01-05", round, []leaderboard.Entry{lifecycleEntry(1, bob, "120")})
	f.assertBoard(t, "usage", "yesterday", "2027-01-03", "2027-01-04", round, []leaderboard.Entry{lifecycleEntry(1, alice, "60")})

	// Monday's yesterday is still editable even though it belongs to the complete week.
	revised := strings.ReplaceAll(lifecycleCorrection, `"revision":"2"`, `"revision":"3"`)
	revised = strings.Replace(revised, `"total_tokens":"60"`, `"total_tokens":"70"`, 1)
	revised = strings.Replace(revised, `"ttft_avg_ms":100`, `"ttft_avg_ms":120`, 1)
	expectRevision(t, f.report(t, "2027-01-03", aSecret, revised, nil), 200, "3")
	round = setTime("2027-01-04T00:00:02Z")
	f.waitRound(t, round)
	assertPeriods(round, "110", "85.00")
	next := setTime("2027-01-05T00:00:00Z")
	if err := reports.AdvanceWindow(ctx, f.db.Writer, next); err != nil {
		t.Fatal(err)
	}
	f.finalize(t, "2026-12-31", bob.ID, true)
	f.finalize(t, "2027-01-03", alice.ID, true)
	round = setTime("2027-01-05T00:00:01Z")
	f.waitRound(t, round)
	assertPeriods(round, "110", "85.00")
}

func TestModelCatalogHotSwapEndToEndPersistenceAndRestart(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "data", "ranking.db")
	seedPath := filepath.Join(dir, "config", "models.json")
	persistPath := models.PersistPath(dbPath)
	v1 := `{"currency":"USD","price_unit":"per_million_tokens","models":[{"model_name":"alpha","alias":[],"prices":{}}]}`
	v2 := `{"currency":"USD","price_unit":"per_million_tokens","models":[{"model_name":"alpha","alias":[],"prices":{}},{"model_name":"beta","alias":[],"prices":{}}]}`
	if err := os.MkdirAll(filepath.Dir(seedPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(seedPath, []byte(v1), 0o600); err != nil {
		t.Fatal(err)
	}

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("ETag", `"remote-v2"`)
		_, _ = io.WriteString(w, v2)
	}))
	defer upstream.Close()

	var clock atomic.Int64
	nowTime := time.Date(2026, 11, 2, 12, 0, 0, 0, time.UTC)
	clock.Store(nowTime.UnixNano())
	now := func() time.Time { return time.Unix(0, clock.Load()).UTC() }

	startInstance := func(remoteURL string) (*lifecycleRuntime, *models.Manager) {
		f := &lifecycleRuntime{reportFixture: &reportFixture{registrationFixture: &registrationFixture{}}}
		var err error
		f.db, err = storage.Open(ctx, dbPath)
		if err != nil {
			t.Fatal(err)
		}
		if err := storage.InitSchema(ctx, f.db.Writer); err != nil {
			t.Fatal(err)
		}
		if err := reports.AdvanceWindow(ctx, f.db.Writer, now()); err != nil {
			t.Fatal(err)
		}
		seed, err := models.LoadSeed(seedPath)
		if err != nil {
			t.Fatal(err)
		}
		var mgr *models.Manager
		mgr, err = models.NewManager(ctx, f.db.Writer, models.ManagerOptions{
			Seed:        &seed,
			PersistPath: persistPath,
			RemoteURL:   remoteURL,
			Now:         now,
			Register: func(regCtx context.Context, cat *models.Catalog) (*models.Registry, error) {
				var reg *models.Registry
				resCh, err := f.writer.EnqueueMaintenance(regCtx, func(txCtx context.Context) error {
					var regErr error
					reg, regErr = models.Register(txCtx, f.db.Writer, cat)
					return regErr
				})
				if err != nil {
					return nil, err
				}
				return reg, <-resCh
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		f.repo = clients.NewRepository(f.db)
		avatarCatalog, err := avatars.Load(avatars.BuiltinFS())
		if err != nil {
			t.Fatal(err)
		}
		f.store = reports.NewStoreWithRegistry(f.db.Writer, mgr.Registry, now)
		f.writer, err = reports.NewWriter(f.store, reports.DefaultWriterOptions())
		if err != nil {
			t.Fatal(err)
		}
		limits := generousReportLimits()
		admission, err := reports.NewAdmission(limits, now)
		if err != nil {
			t.Fatal(err)
		}
		reader, err := statistics.NewReader(f.db.Reader, statistics.DefaultMaxCandidates, statistics.DefaultReadTimeout)
		if err != nil {
			t.Fatal(err)
		}
		opts := cache.DefaultOptions()
		opts.Interval, opts.Now = 25*time.Millisecond, now
		logger := slog.New(slog.NewTextHandler(io.Discard, nil))
		f.cache, err = cache.New(reader, leaderboard.ItemsWithModels(mgr.Registry), opts, logger)
		if err != nil {
			t.Fatal(err)
		}
		ready := readiness.NewWithRegistry(f.db, mgr.Registry, avatarCatalog, f.cache)
		f.router = httpserver.NewRouterWithReadiness(logger, ready.Ready)
		if err := f.router.SetTrustedProxies(nil); err != nil {
			t.Fatal(err)
		}
		settings := defaultRegistrationSettings()
		settings.service.Now = now
		f.mountRegistration(t, settings, avatarCatalog)
		if err := httpserver.MountReports(f.router, auth.NewAuthenticator(f.repo), admission, f.writer, int64(limits.MaxBodyBytes)); err != nil {
			t.Fatal(err)
		}
		publicRead, err := httpserver.NewPublicRead(httpserver.DefaultPublicReadOptions())
		if err != nil {
			t.Fatal(err)
		}
		if err := httpserver.MountLeaderboards(f.router, f.cache, publicRead); err != nil {
			t.Fatal(err)
		}
		if err := httpserver.MountModels(f.router, mgr, publicRead); err != nil {
			t.Fatal(err)
		}
		adminSvc, err := admin.New(admin.Owner{Username: "owner", Password: "isolated-test-password"}, f.db)
		if err != nil {
			t.Fatal(err)
		}
		if err := httpserver.MountAdmin(f.router, adminSvc, nil, logger, httpserver.AdminHTTPOptions{
			AllowLocalHTTP: true,
			Models:         mgr,
		}); err != nil {
			t.Fatal(err)
		}
		f.server = httptest.NewServer(f.router)
		f.server.Client().Timeout = 5 * time.Second
		worker, cancel := context.WithCancel(ctx)
		done := make(chan error, 1)
		f.cacheCancel, f.cacheDone = cancel, done
		go func() { done <- f.cache.Run(worker) }()
		f.waitRound(t, now())
		return f, mgr
	}

	// 启动实例 1：仅收录 alpha，上报 alpha+beta 时只计入 alpha (80)。
	f, mgr := startInstance(upstream.URL + "/models.json")
	t.Cleanup(func() { mgr.Close(); f.close(t) })
	secret := testSecret(21)
	alice := f.register(t, secret, 21, "Alice")
	expectRevision(t, f.report(t, "2026-11-02", secret, lifecycleFirst, nil), 200, "1")
	if got := f.scalar(t, `SELECT total_tokens FROM daily_stats WHERE day='2026-11-02' AND client_id=? AND model_id=0`, alice.ID); got != 80 {
		t.Fatalf("before refresh total_tokens=%d, want 80", got)
	}
	resp, err := f.server.Client().Get(f.server.URL + "/v1/models")
	if err != nil {
		t.Fatal(err)
	}
	rawV1, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(rawV1) != v1 {
		t.Fatalf("initial /v1/models: %d %q", resp.StatusCode, string(rawV1))
	}

	// 通过管理员接口手动同步至 v2（新增 beta），通过 writer 维护槽注册并落盘 /data/models.json。
	loginReq, _ := http.NewRequest(http.MethodPost, f.server.URL+"/v1/admin/session", strings.NewReader(`{"username":"owner","password":"isolated-test-password"}`))
	loginReq.Header.Set("Content-Type", "application/json")
	loginReq.Header.Set("Origin", f.server.URL)
	loginResp, err := f.server.Client().Do(loginReq)
	if err != nil || loginResp.StatusCode != http.StatusOK {
		t.Fatalf("admin login: %v %v", err, loginResp)
	}
	var sess struct {
		CSRF                 string `json:"csrf_token"`
		ModelsRefreshEnabled bool   `json:"models_refresh_enabled"`
	}
	if err := json.NewDecoder(loginResp.Body).Decode(&sess); err != nil || !sess.ModelsRefreshEnabled {
		t.Fatalf("login session: %+v %v", sess, err)
	}
	adminCookieVal := loginResp.Cookies()[0].Name + "=" + loginResp.Cookies()[0].Value
	loginResp.Body.Close()

	syncReq, _ := http.NewRequest(http.MethodPost, f.server.URL+"/v1/admin/models/refresh", nil)
	syncReq.Header.Set("Origin", f.server.URL)
	syncReq.Header.Set("Cookie", adminCookieVal)
	syncReq.Header.Set("X-CSRF-Token", sess.CSRF)
	syncResp, err := f.server.Client().Do(syncReq)
	if err != nil || syncResp.StatusCode != http.StatusOK {
		t.Fatalf("admin refresh: %v %v", err, syncResp)
	}
	var syncBody struct {
		Updated    bool `json:"updated"`
		ModelCount int  `json:"model_count"`
	}
	if err := json.NewDecoder(syncResp.Body).Decode(&syncBody); err != nil || !syncBody.Updated || syncBody.ModelCount != 2 {
		t.Fatalf("sync body: %+v %v", syncBody, err)
	}
	syncResp.Body.Close()

	// 上报 revision=2：此时 beta 已热生效，总计变为 80 + 40 = 120。
	rev2 := strings.Replace(lifecycleFirst, `"revision":"1"`, `"revision":"2"`, 1)
	expectRevision(t, f.report(t, "2026-11-02", secret, rev2, nil), 200, "2")
	if got := f.scalar(t, `SELECT total_tokens FROM daily_stats WHERE day='2026-11-02' AND client_id=? AND model_id=0`, alice.ID); got != 120 {
		t.Fatalf("after refresh total_tokens=%d, want 120", got)
	}

	// 关闭后离线重启（不配置远程 URL，且种子文件仍为 v1），应直接从 /data/models.json 恢复 v2。
	mgr.Close()
	f.close(t)

	f2, mgr2 := startInstance("")
	defer func() { mgr2.Close(); f2.close(t) }()
	resp2, err := f2.server.Client().Get(f2.server.URL + "/v1/models")
	if err != nil {
		t.Fatal(err)
	}
	rawV2, _ := io.ReadAll(resp2.Body)
	resp2.Body.Close()
	if resp2.StatusCode != http.StatusOK || string(rawV2) != v2 {
		t.Fatalf("persisted /v1/models after restart: %d %q", resp2.StatusCode, string(rawV2))
	}
}

func TestOverallLeaderboardAppliesModelTiersEndToEnd(t *testing.T) {
	dir := t.TempDir()
	catalogPath := filepath.Join(dir, "models.json")
	if err := os.WriteFile(catalogPath, []byte(`{
		"currency":"USD",
		"price_unit":"per_million_tokens",
		"models":[
			{"model_name":"free-flash","alias":[],"prices":{"default":{"input":"0","output":"0","cache_read":"0","cache_write":null}}},
			{"model_name":"mid-coder","alias":[],"prices":{"default":{"input":"1","output":"5","cache_read":"0.1","cache_write":null}}},
			{"model_name":"model-frontier","alias":[],"prices":{"default":{"input":"5","output":"25","cache_read":"0.5","cache_write":"6.25"}}}
		]
	}`), 0o600); err != nil {
		t.Fatal(err)
	}
	var clock atomic.Int64
	when := time.Date(2026, 11, 2, 12, 0, 0, 0, time.UTC)
	clock.Store(when.UnixNano())
	f := startLifecycle(t, filepath.Join(dir, "tiers.db"), catalogPath, &clock, true)
	const day = "2026-11-02"
	frontierSecret, freeSecret := testSecret(31), testSecret(32)
	frontierSeat := f.register(t, frontierSecret, 31, "FrontierAgent")
	freeSeat := f.register(t, freeSecret, 32, "FreeFarmer")

	frontierReport := `{"schema_version":1,"revision":"1","items":[{"model":"model-frontier","total_tokens":"2000000000","input_tokens":"1970000000","output_tokens":"30000000","cache_read_tokens":"1910000000","cache_write_tokens":"0","reasoning_tokens":"6000000","request_count":"15000","success_count":"14970","ttft_avg_ms":5000,"ttft_samples":"14970","latency_avg_ms":10000,"latency_samples":"14970"}]}`
	freeReport := `{"schema_version":1,"revision":"1","items":[{"model":"free-flash","total_tokens":"2500000000","input_tokens":"2497000000","output_tokens":"3000000","cache_read_tokens":"2472000000","cache_write_tokens":"0","reasoning_tokens":"0","request_count":"25000","success_count":"24975","ttft_avg_ms":250,"ttft_samples":"24975","latency_avg_ms":600,"latency_samples":"24975"}]}`

	expectRevision(t, f.report(t, day, frontierSecret, frontierReport, nil), 200, "1")
	expectRevision(t, f.report(t, day, freeSecret, freeReport, nil), 200, "1")
	when = when.Add(time.Second)
	clock.Store(when.UnixNano())
	f.waitRound(t, when)

	usage := f.readBoard(t, "usage", "today")
	if len(usage.Entries) != 2 || usage.Entries[0].ClientID != strconv.FormatInt(freeSeat.ID, 10) {
		t.Fatalf("usage board should still rank raw tokens first: %+v", usage.Entries)
	}
	overall := f.readBoard(t, "overall", "today")
	if len(overall.Entries) != 2 || overall.Entries[0].ClientID != strconv.FormatInt(frontierSeat.ID, 10) ||
		overall.Entries[0].Rank != 1 || overall.Entries[1].Rank != 2 {
		t.Fatalf("overall board should rank the frontier model strictly ahead of free flash: %+v", overall.Entries)
	}
	// model-frontier: uncached=60M*5 + cr=1910M*0.5 + out=30M*25 = 300 + 955 + 750 = $2005.00; free-flash = $0 -> excluded.
	cost := f.readBoard(t, "cost", "today")
	if len(cost.Entries) != 1 || cost.Entries[0].ClientID != strconv.FormatInt(frontierSeat.ID, 10) ||
		cost.Entries[0].Rank != 1 || cost.Entries[0].Metric != "2005.00" {
		t.Fatalf("cost board mismatch: %+v", cost.Entries)
	}
}

func TestCostLeaderboardReflectsModelCatalogHotRefresh(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "cost-refresh.db")
	v1 := `{"currency":"USD","price_unit":"per_million_tokens","models":[{"model_name":"alpha","alias":[],"prices":{"default":{"input":"2","output":"10","cache_read":"0.2","cache_write":null}}}]}`
	v2 := `{"currency":"USD","price_unit":"per_million_tokens","models":[{"model_name":"alpha","alias":[],"prices":{"default":{"input":"4","output":"20","cache_read":"0.4","cache_write":null}}}]}`
	var currentCatalog atomic.Value
	currentCatalog.Store(v1)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, currentCatalog.Load().(string))
	}))
	defer upstream.Close()

	seedPath := filepath.Join(dir, "seed-models.json")
	if err := os.WriteFile(seedPath, []byte(v1), 0o600); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	var clock atomic.Int64
	when := time.Date(2026, 11, 2, 12, 0, 0, 0, time.UTC)
	clock.Store(when.UnixNano())
	now := func() time.Time { return time.Unix(0, clock.Load()).UTC() }

	f := &lifecycleRuntime{reportFixture: &reportFixture{registrationFixture: &registrationFixture{}}}
	var err error
	f.db, err = storage.Open(ctx, dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := storage.InitSchema(ctx, f.db.Writer); err != nil {
		t.Fatal(err)
	}
	if err := reports.AdvanceWindow(ctx, f.db.Writer, now()); err != nil {
		t.Fatal(err)
	}
	var cachePtr atomic.Pointer[cache.Cache]
	var roundReg atomic.Pointer[models.Registry]
	mgr, err := models.NewManager(ctx, f.db.Writer, models.ManagerOptions{
		SeedPath:    seedPath,
		PersistPath: models.PersistPath(dbPath),
		RemoteURL:   upstream.URL + "/models.json",
		Register: func(regCtx context.Context, cat *models.Catalog) (*models.Registry, error) {
			var reg *models.Registry
			resCh, err := f.writer.EnqueueMaintenance(regCtx, func(txCtx context.Context) error {
				var regErr error
				reg, regErr = models.Register(txCtx, f.db.Writer, cat)
				return regErr
			})
			if err != nil {
				return nil, err
			}
			return reg, <-resCh
		},
		OnUpdated: func() {
			if cs := cachePtr.Load(); cs != nil {
				cs.RequestRefresh()
			}
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { mgr.Close(); f.close(t) })
	roundReg.Store(mgr.Registry())

	f.repo = clients.NewRepository(f.db)
	avatarCatalog, err := avatars.Load(avatars.BuiltinFS())
	if err != nil {
		t.Fatal(err)
	}
	f.store = reports.NewStoreWithRegistry(f.db.Writer, mgr.Registry, now)
	f.writer, err = reports.NewWriter(f.store, reports.DefaultWriterOptions())
	if err != nil {
		t.Fatal(err)
	}
	limits := generousReportLimits()
	admission, err := reports.NewAdmission(limits, now)
	if err != nil {
		t.Fatal(err)
	}
	reader, err := statistics.NewReader(f.db.Reader, statistics.DefaultMaxCandidates, statistics.DefaultReadTimeout)
	if err != nil {
		t.Fatal(err)
	}
	opts := cache.DefaultOptions()
	opts.Interval = time.Hour
	opts.Now = now
	opts.OnRoundStart = func() { roundReg.Store(mgr.Registry()) }
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	f.cache, err = cache.New(reader, leaderboard.ItemsWithModels(roundReg.Load), opts, logger)
	if err != nil {
		t.Fatal(err)
	}
	cachePtr.Store(f.cache)
	ready := readiness.NewWithRegistry(f.db, mgr.Registry, avatarCatalog, f.cache)
	f.router = httpserver.NewRouterWithReadiness(logger, ready.Ready)
	if err := f.router.SetTrustedProxies(nil); err != nil {
		t.Fatal(err)
	}
	settings := defaultRegistrationSettings()
	settings.service.Now = now
	f.mountRegistration(t, settings, avatarCatalog)
	if err := httpserver.MountReports(f.router, auth.NewAuthenticator(f.repo), admission, f.writer, int64(limits.MaxBodyBytes)); err != nil {
		t.Fatal(err)
	}
	publicRead, err := httpserver.NewPublicRead(httpserver.DefaultPublicReadOptions())
	if err != nil {
		t.Fatal(err)
	}
	if err := httpserver.MountLeaderboards(f.router, f.cache, publicRead); err != nil {
		t.Fatal(err)
	}
	f.server = httptest.NewServer(f.router)
	f.server.Client().Timeout = 5 * time.Second
	worker, cancel := context.WithCancel(ctx)
	done := make(chan error, 1)
	f.cacheCancel, f.cacheDone = cancel, done
	go func() { done <- f.cache.Run(worker) }()
	f.waitRound(t, now())

	const day = "2026-11-02"
	secret := testSecret(41)
	seat := f.register(t, secret, 41, "CostWatcher")
	// input=1M (uncached=500k, cr=500k), output=100k:
	// v1: 0.5*2 + 0.5*0.2 + 0.1*10 = 1.00 + 0.10 + 1.00 = $2.10
	// v2: 0.5*4 + 0.5*0.4 + 0.1*20 = 2.00 + 0.20 + 2.00 = $4.20
	report := `{"schema_version":1,"revision":"1","items":[{"model":"alpha","total_tokens":"1100000","input_tokens":"1000000","output_tokens":"100000","cache_read_tokens":"500000","cache_write_tokens":"0","reasoning_tokens":"0","request_count":"10","success_count":"10"}]}`
	expectRevision(t, f.report(t, day, secret, report, nil), 200, "1")
	when = when.Add(time.Second)
	clock.Store(when.UnixNano())
	f.cache.RequestRefresh()
	f.waitRound(t, when)

	first := f.readBoard(t, "cost", "today")
	if len(first.Entries) != 1 || first.Entries[0].ClientID != strconv.FormatInt(seat.ID, 10) || first.Entries[0].Metric != "2.10" {
		t.Fatalf("v1 cost board = %+v, want 2.10", first.Entries)
	}

	// 热更新目录单价翻倍后自动触发 OnUpdated -> RequestRefresh，无需等待 1h 定时器即可刷新总价榜为 $4.20。
	currentCatalog.Store(v2)
	when = when.Add(time.Second)
	clock.Store(when.UnixNano())
	res, err := mgr.Refresh(ctx)
	if err != nil || !res.Updated {
		t.Fatalf("model refresh failed: res=%+v err=%v", res, err)
	}
	f.waitRound(t, when)

	second := f.readBoard(t, "cost", "today")
	if len(second.Entries) != 1 || second.Entries[0].ClientID != strconv.FormatInt(seat.ID, 10) || second.Entries[0].Metric != "4.20" {
		t.Fatalf("v2 cost board after hot refresh = %+v, want 4.20", second.Entries)
	}

	// 热更新为非 per_million_tokens 单位目录时，目录仍成功切换且 usage 榜保持可用，总价榜清空而不发布错误 USD 估算。
	v3 := `{"currency":"USD","price_unit":"per_1k_tokens","models":[{"model_name":"alpha","alias":[],"prices":{"default":{"input":"0.004","output":"0.02","cache_read":"0.0004","cache_write":null}}}]}`
	currentCatalog.Store(v3)
	when = when.Add(time.Second)
	clock.Store(when.UnixNano())
	res, err = mgr.Refresh(ctx)
	if err != nil || !res.Updated {
		t.Fatalf("incompatible-unit model refresh failed: res=%+v err=%v", res, err)
	}
	f.waitRound(t, when)

	third := f.readBoard(t, "cost", "today")
	if len(third.Entries) != 0 {
		t.Fatalf("v3 incompatible price_unit should disable cost board, got %+v", third.Entries)
	}
	if usage := f.readBoard(t, "usage", "today"); len(usage.Entries) != 1 || usage.Entries[0].Metric != "1100000" {
		t.Fatalf("usage board should remain intact after incompatible cost-unit refresh: %+v", usage.Entries)
	}
}
