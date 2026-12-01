package test

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"cpa-usage-ranking/internal/auth"
	"cpa-usage-ranking/internal/httpserver"
	"cpa-usage-ranking/internal/models"
	"cpa-usage-ranking/internal/reports"
)

const reportJSON = `{"schema_version":1,"revision":"1","items":[{"model":"alpha","total_tokens":"10","input_tokens":"8","output_tokens":"2","cache_read_tokens":"3","cache_write_tokens":"1","reasoning_tokens":"1","request_count":"2","success_count":"1","ttft_avg_ms":null,"ttft_samples":"0","latency_avg_ms":2,"latency_samples":"2"}]}`

type reportFixture struct {
	*registrationFixture
	clock  atomic.Int64
	writer *reports.Writer
	store  *reports.Store
}

func reportSetup(t *testing.T, registration registrationSettings, limits reports.IngestionLimits, processor func(*reports.Store) reports.SnapshotProcessor) *reportFixture {
	t.Helper()
	f := &reportFixture{registrationFixture: newRegistrationFixture(t, registration)}
	f.clock.Store(time.Date(2026, 11, 1, 12, 0, 0, 0, time.UTC).UnixNano())
	path := filepath.Join(t.TempDir(), "models.json")
	if err := os.WriteFile(path, []byte(`{"currency":"USD","price_unit":"per_million_tokens","models":[{"model_name":"alpha","alias":["alias"],"prices":{}}]}`), 0600); err != nil {
		t.Fatal(err)
	}
	catalog, err := models.Load(path)
	if err != nil {
		t.Fatal(err)
	}
	registry, err := models.Register(context.Background(), f.db.Writer, catalog)
	if err != nil {
		t.Fatal(err)
	}
	f.store = reports.NewStore(f.db.Writer, registry, func() time.Time { return time.Unix(0, f.clock.Load()).UTC() })
	var apply reports.SnapshotProcessor = f.store
	if processor != nil {
		apply = processor(f.store)
	}
	f.writer, err = reports.NewWriter(apply, reports.WriterOptions{QueueCapacity: 1, TransactionTimeout: 5 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := f.writer.Close(ctx); err != nil {
			t.Error(err)
		}
	})
	admission, err := reports.NewAdmission(limits, func() time.Time { return time.Unix(0, f.clock.Load()).UTC() })
	if err != nil {
		t.Fatal(err)
	}
	if err := httpserver.MountReports(f.router, auth.NewAuthenticator(f.repo), admission, f.writer, int64(limits.MaxBodyBytes)); err != nil {
		t.Fatal(err)
	}
	return f
}

func generousReportLimits() reports.IngestionLimits {
	l := reports.DefaultIngestionLimits()
	l.ClientBurst, l.GlobalBurst = 100, 1000
	return l
}

func gzipBytes(t *testing.T, raw []byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := gzip.NewWriter(&buf)
	if _, err := zw.Write(raw); err != nil {
		t.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func (f *reportFixture) reportBytes(t *testing.T, day, secret string, body []byte, headers map[string]string) registrationResponse {
	t.Helper()
	r, err := http.NewRequest(http.MethodPut, f.server.URL+"/v1/clients/report/"+day, bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	r.Header.Set("Content-Type", "application/json")
	if secret != "" {
		r.Header.Set("Authorization", "Bearer "+secret)
	}
	for k, v := range headers {
		if v == "" {
			r.Header.Del(k)
		} else {
			r.Header.Set(k, v)
		}
	}
	res, err := f.server.Client().Do(r)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	data, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatal(err)
	}
	return registrationResponse{status: res.StatusCode, header: res.Header, body: data}
}

func (f *reportFixture) report(t *testing.T, day, secret, body string, headers map[string]string) registrationResponse {
	t.Helper()
	return f.reportBytes(t, day, secret, []byte(body), headers)
}

func expectRevision(t *testing.T, response registrationResponse, status int, revision string) {
	t.Helper()
	var body struct {
		Revision string `json:"revision"`
	}
	if err := json.Unmarshal(response.body, &body); err != nil || response.status != status || body.Revision != revision {
		t.Fatalf("response %d %s; wanted %d revision %s", response.status, response.body, status, revision)
	}
	if response.header.Get("Cache-Control") != "no-store" {
		t.Fatal("report response cached")
	}
}

func TestReportHTTPIdentityRevisionsWindowsAndRegistrationSwitch(t *testing.T) {
	settings := defaultRegistrationSettings()
	settings.service.Enabled = false
	f := reportSetup(t, settings, generousReportLimits(), nil)
	first, second := f.seed(t, testSecret(1)), f.seed(t, testSecret(2))
	a, b := testSecret(1), testSecret(2)
	day := "2026-11-01"
	requireHTTPError(t, f.api(t, "PUT", "/v1/reports/"+day, reportJSON, a, nil), 404, "not_found")
	expectRevision(t, f.report(t, day, a, reportJSON, nil), 200, "1")
	expectRevision(t, f.report(t, day, b, reportJSON, nil), 200, "1")
	expectRevision(t, f.report(t, day, a, reportJSON, nil), 200, "1")
	changed := strings.Replace(reportJSON, `"total_tokens":"10"`, `"total_tokens":"11"`, 1)
	expectRevision(t, f.report(t, day, a, changed, nil), 409, "1")
	jump := strings.Replace(changed, `"revision":"1"`, `"revision":"9"`, 1)
	expectRevision(t, f.report(t, day, a, jump, nil), 200, "9")
	expectRevision(t, f.report(t, day, a, reportJSON, nil), 409, "9")
	var aTotal, bTotal int64
	if err := f.db.Reader.QueryRow(`SELECT total_tokens FROM daily_stats WHERE client_id=? AND day=? AND model_id=0`, first.ID, day).Scan(&aTotal); err != nil {
		t.Fatal(err)
	}
	if err := f.db.Reader.QueryRow(`SELECT total_tokens FROM daily_stats WHERE client_id=? AND day=? AND model_id=0`, second.ID, day).Scan(&bTotal); err != nil {
		t.Fatal(err)
	}
	if aTotal != 11 || bTotal != 10 {
		t.Fatalf("client isolation: %d %d", aTotal, bTotal)
	}
	// 未知扩展字段（含伪造的 client_id）应被静默忽略，且绝不能影响已鉴权的席位归属。
	claim := strings.Replace(reportJSON, `"revision":"1"`, `"client_id":`+strconv.FormatInt(second.ID, 10)+`,"revision":"10"`, 1)
	expectRevision(t, f.report(t, day, a, claim, nil), 200, "10")
	if err := f.db.Reader.QueryRow(`SELECT total_tokens FROM daily_stats WHERE client_id=? AND day=? AND model_id=0`, first.ID, day).Scan(&aTotal); err != nil {
		t.Fatal(err)
	}
	if err := f.db.Reader.QueryRow(`SELECT total_tokens FROM daily_stats WHERE client_id=? AND day=? AND model_id=0`, second.ID, day).Scan(&bTotal); err != nil {
		t.Fatal(err)
	}
	if aTotal != 10 || bTotal != 10 {
		t.Fatalf("unknown client_id altered another seat: %d %d", aTotal, bTotal)
	}
	requireHTTPError(t, f.report(t, "2026-11-02", a, reportJSON, nil), 422, "future_day")
	requireHTTPError(t, f.report(t, "2026-02-29", a, reportJSON, nil), 422, "invalid_day")
	requireHTTPError(t, f.report(t, "2026-10-30", a, reportJSON, nil), 410, "expired_day")
	requireHTTPError(t, f.report(t, day, "", reportJSON, nil), 401, "invalid_credential")
	if err := f.repo.SetDisabled(context.Background(), second.ID, true); err != nil {
		t.Fatal(err)
	}
	requireHTTPError(t, f.report(t, day, b, reportJSON, nil), 403, "client_disabled")
	requireHTTPError(t, f.send(t, validStartBody, testSecret(3), nil), 503, "registration_closed")
	if strings.Contains(f.logs.String(), a) || strings.Contains(f.logs.String(), reportJSON) {
		t.Fatal("sensitive report was logged")
	}
}

func TestReportHTTPIgnoresLegacyTierAndMergesDuplicateModels(t *testing.T) {
	f := reportSetup(t, defaultRegistrationSettings(), generousReportLimits(), nil)
	secret := testSecret(1)
	client := f.seed(t, secret)
	for i, value := range []string{`"default"`, `null`} {
		rev := strconv.Itoa(i + 1)
		body := strings.Replace(strings.Replace(reportJSON, `"revision":"1"`, `"revision":"`+rev+`"`, 1), `"model":"alpha"`, `"model":"alpha","service_tier":`+value, 1)
		expectRevision(t, f.report(t, "2026-11-01", secret, body, nil), 200, rev)
	}
	item := strings.TrimSuffix(strings.SplitN(reportJSON, `"items":[`, 2)[1], `]}`)
	aliasItem := strings.Replace(item, `"model":"alpha"`, `"model":"alias"`, 1)
	prefixedItem := strings.Replace(item, `"model":"alpha"`, `"model":"route/alpha"`, 1)
	mergedBody := strings.TrimSuffix(strings.Replace(reportJSON, `"revision":"1"`, `"revision":"3"`, 1), `]}`) + `,` + aliasItem + `,` + prefixedItem + `]}`
	expectRevision(t, f.report(t, "2026-11-01", secret, mergedBody, nil), 200, "3")
	var totalTokens, reqCount int64
	if err := f.db.Reader.QueryRow(`SELECT total_tokens, request_count FROM daily_stats WHERE client_id=? AND day='2026-11-01' AND model_id=0`, client.ID).Scan(&totalTokens, &reqCount); err != nil {
		t.Fatal(err)
	}
	if totalTokens != 30 || reqCount != 6 {
		t.Fatalf("duplicate models were not merged: tokens=%d requests=%d", totalTokens, reqCount)
	}
	// 单条异常模型名、null 可选计数与字符串耗时均值均不应导致整包拒收。
	tolerantBody := `{"schema_version":1,"revision":"4","items":[` +
		`{"model":"vendor/","total_tokens":"999","request_count":"5"},` +
		`{"model":"alpha","total_tokens":"15","input_tokens":null,"output_tokens":null,"request_count":"2","success_count":"2","ttft_avg_ms":"125.5","ttft_samples":"2","latency_avg_ms":"320.25","latency_samples":"2"}` +
		`]}`
	expectRevision(t, f.report(t, "2026-11-01", secret, tolerantBody, nil), 200, "4")
	if err := f.db.Reader.QueryRow(`SELECT total_tokens, request_count FROM daily_stats WHERE client_id=? AND day='2026-11-01' AND model_id=0`, client.ID).Scan(&totalTokens, &reqCount); err != nil {
		t.Fatal(err)
	}
	if totalTokens != 15 || reqCount != 2 {
		t.Fatalf("tolerant report persistence mismatch: tokens=%d requests=%d", totalTokens, reqCount)
	}
}

func TestReportHTTPFlexibleContentTypeAndGzip(t *testing.T) {
	limits := generousReportLimits()
	limits.MaxBodyBytes = len(reportJSON) + 32
	f := reportSetup(t, defaultRegistrationSettings(), limits, nil)
	secret := testSecret(1)
	f.seed(t, secret)
	day := "2026-11-01"

	// 允许省略 Content-Type，且支持 gzip 压缩请求体（含大小写变体）。
	expectRevision(t, f.report(t, day, secret, reportJSON, map[string]string{"Content-Type": ""}), 200, "1")
	rev2 := strings.Replace(reportJSON, `"revision":"1"`, `"revision":2`, 1)
	expectRevision(t, f.reportBytes(t, day, secret, gzipBytes(t, []byte(rev2)), map[string]string{"Content-Encoding": "GZIP", "Content-Type": ""}), 200, "2")

	// 非法 gzip 流返回 422，不支持的编码返回 415。
	requireHTTPError(t, f.report(t, day, secret, reportJSON, map[string]string{"Content-Encoding": "gzip"}), 422, "invalid_report")
	requireHTTPError(t, f.report(t, day, secret, reportJSON, map[string]string{"Content-Encoding": "br"}), 415, "unsupported_media_type")

	// 解压后超出 MaxBodyBytes 的压缩炸弹返回 413。
	inflated := reportJSON + strings.Repeat(" ", limits.MaxBodyBytes+64)
	compressedBomb := gzipBytes(t, []byte(inflated))
	if len(compressedBomb) > limits.MaxBodyBytes {
		t.Fatalf("expected compressed bomb smaller than limit: %d > %d", len(compressedBomb), limits.MaxBodyBytes)
	}
	requireHTTPError(t, f.reportBytes(t, day, secret, compressedBomb, map[string]string{"Content-Encoding": "gzip"}), 413, "request_too_large")
}

func TestReportHTTPBadInputLimitsAndIndependentHealth(t *testing.T) {
	limits := generousReportLimits()
	limits.ClientBurst = 20
	limits.MaxBodyBytes = len(reportJSON) + 16
	limits.MaxItems = 1
	f := reportSetup(t, defaultRegistrationSettings(), limits, nil)
	secret := testSecret(1)
	f.seed(t, secret)
	day := "2026-11-01"
	for _, tc := range []struct {
		body    string
		headers map[string]string
		status  int
		code    string
	}{
		{`{`, nil, 422, "invalid_report"},
		{strings.Replace(reportJSON, `"revision":"1"`, `"revision":null`, 1), nil, 422, "invalid_report"},
		{reportJSON + strings.Repeat(" ", 17), nil, 413, "request_too_large"},
		{`{"schema_version":1,"revision":"1","items":[{},{}]}`, nil, 422, "too_many_items"},
		{reportJSON, map[string]string{"Content-Type": "text/plain"}, 415, "unsupported_media_type"},
		{reportJSON, map[string]string{"Content-Encoding": "br"}, 415, "unsupported_media_type"},
		{reportJSON, map[string]string{"Content-Encoding": "gzip"}, 422, "invalid_report"},
	} {
		requireHTTPError(t, f.report(t, day, secret, tc.body, tc.headers), tc.status, tc.code)
	}
	requireHTTPError(t, f.report(t, day, "", strings.Repeat("x", limits.MaxBodyBytes+100), nil), 401, "invalid_credential")
	chunked, err := http.NewRequest(http.MethodPut, f.server.URL+"/v1/clients/report/"+day, strings.NewReader(reportJSON+strings.Repeat(" ", 17)))
	if err != nil {
		t.Fatal(err)
	}
	chunked.ContentLength = -1
	chunked.TransferEncoding = []string{"chunked"}
	chunked.Header.Set("Content-Type", "application/json")
	chunked.Header.Set("Authorization", "Bearer "+secret)
	chunkedResponse, err := f.server.Client().Do(chunked)
	if err != nil {
		t.Fatal(err)
	}
	chunkedBody, err := io.ReadAll(chunkedResponse.Body)
	chunkedResponse.Body.Close()
	if err != nil {
		t.Fatal(err)
	}
	requireHTTPError(t, registrationResponse{status: chunkedResponse.StatusCode, header: chunkedResponse.Header, body: chunkedBody}, 413, "request_too_large")

	limited := reports.DefaultIngestionLimits()
	limited.GlobalBurst = 100
	g := reportSetup(t, defaultRegistrationSettings(), limited, nil)
	g.seed(t, secret)
	for range limited.ClientBurst {
		expectRevision(t, g.report(t, day, secret, reportJSON, nil), 200, "1")
	}
	response := g.report(t, day, secret, reportJSON, nil)
	requireHTTPError(t, response, 429, "report_rate_limited")
	if response.header.Get("Retry-After") != "10" {
		t.Fatalf("retry-after: %s", response.header.Get("Retry-After"))
	}
	health, err := g.server.Client().Get(g.server.URL + "/healthz")
	if err != nil {
		t.Fatal(err)
	}
	health.Body.Close()
	if health.StatusCode != 200 {
		t.Fatal("report limit affected health")
	}
	if got := g.send(t, validStartBody, testSecret(2), nil); got.status != 200 {
		t.Fatalf("report limit affected registration: %d %s", got.status, got.body)
	}
}

func TestReportHTTPDatabaseFailureNeverConfirms(t *testing.T) {
	f := reportSetup(t, defaultRegistrationSettings(), generousReportLimits(), nil)
	client := f.seed(t, testSecret(1))
	day := "2026-11-01"
	expectRevision(t, f.report(t, day, testSecret(1), reportJSON, nil), 200, "1")
	if _, err := f.db.Writer.Exec(`CREATE TRIGGER fail_report BEFORE UPDATE ON daily_stats WHEN NEW.model_id>0 BEGIN SELECT RAISE(ABORT,'injected'); END`); err != nil {
		t.Fatal(err)
	}
	changed := strings.Replace(strings.Replace(reportJSON, `"revision":"1"`, `"reporting_client":"oh-my-cpa","revision":"2"`, 1), `"total_tokens":"10"`, `"total_tokens":"11"`, 1)
	r := f.report(t, day, testSecret(1), changed, nil)
	requireHTTPError(t, r, 500, "internal_error")
	if strings.Contains(string(r.body), "injected") || strings.Contains(string(r.body), testSecret(1)) || strings.Contains(string(r.body), changed) {
		t.Fatal("database error leaked data")
	}
	var revision, sum int64
	var reportingClient string
	if err := f.db.Reader.QueryRow(`SELECT reporting_client FROM client_writers WHERE client_id=?`, client.ID).Scan(&reportingClient); err != nil {
		t.Fatal(err)
	}
	if err := f.db.Reader.QueryRow(`SELECT revision FROM daily_writer_versions WHERE client_id=?`, client.ID).Scan(&revision); err != nil {
		t.Fatal(err)
	}
	if err := f.db.Reader.QueryRow(`SELECT sum(total_tokens) FROM daily_stats WHERE client_id=?`, client.ID).Scan(&sum); err != nil {
		t.Fatal(err)
	}
	if revision != 1 || sum != 20 || reportingClient != "" {
		t.Fatal("database failure left a partial report")
	}
}

type httpProcessor func(context.Context, int64, string, reports.Prepared) (int64, error)

func (p httpProcessor) Apply(ctx context.Context, id int64, day string, input reports.Prepared) (int64, error) {
	return p(ctx, id, day, input)
}

func TestReportHTTPQueueFullAndShutdown(t *testing.T) {
	started := make(chan struct{})
	f := reportSetup(t, defaultRegistrationSettings(), generousReportLimits(), func(_ *reports.Store) reports.SnapshotProcessor {
		return httpProcessor(func(ctx context.Context, _ int64, _ string, _ reports.Prepared) (int64, error) {
			close(started)
			<-ctx.Done()
			return 0, ctx.Err()
		})
	})
	f.seed(t, testSecret(1))
	first := make(chan registrationResponse, 1)
	go func() { first <- f.report(t, "2026-11-01", testSecret(1), reportJSON, nil) }()
	<-started
	second, err := f.writer.Enqueue(context.Background(), 1, "2026-11-01", reports.Prepared{})
	if err != nil {
		t.Fatal(err)
	}
	r := f.report(t, "2026-11-01", testSecret(1), reportJSON, nil)
	requireHTTPError(t, r, 503, "report_overloaded")
	if r.header.Get("Retry-After") != "1" {
		t.Fatal("missing overload retry")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := f.writer.Close(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("shutdown: %v", err)
	}
	requireHTTPError(t, <-first, 503, "report_overloaded")
	if result := <-second; !errors.Is(result.Err, context.Canceled) {
		t.Fatal(result.Err)
	}
	requireHTTPError(t, f.report(t, "2026-11-01", testSecret(1), reportJSON, nil), 503, "report_overloaded")
}

func TestClientRequestRateLimitBeforeCredentialLookup(t *testing.T) {
	f := reportSetup(t, defaultRegistrationSettings(), generousReportLimits(), nil)
	httpserver.MountWithdraw(f.router, f.repo, nil)
	// Use a well-formed but unregistered credential, so the allowed requests
	// reach SQLite rather than failing credential syntax validation.
	secret := testSecret(42)
	attempt := func(method, path, peer string) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(method, path, nil)
		r.RemoteAddr = peer
		r.Header.Set("Authorization", "Bearer "+secret)
		w := httptest.NewRecorder()
		f.router.ServeHTTP(w, r)
		return w
	}
	const reportPath = "/v1/clients/report/2026-11-01"
	for range 32 {
		if got := attempt(http.MethodPut, reportPath, "[2001:db8::1]:1234").Code; got != 401 {
			t.Fatalf("within source budget: got %d", got)
		}
	}
	for _, req := range [][2]string{{http.MethodPut, reportPath}, {http.MethodPost, "/v1/clients/withdraw"}} {
		w := attempt(req[0], req[1], "[2001:db8::2]:5678")
		if w.Code != 429 || w.Header().Get("Retry-After") != "1" {
			t.Fatalf("%s within exhausted /64: got %d %s", req[0], w.Code, w.Body)
		}
	}
	if got := attempt(http.MethodPut, reportPath, "[2001:db8:0:1::1]:1234").Code; got != 401 {
		t.Fatalf("independent source: got %d", got)
	}
}

type signaledReader struct {
	io.Reader
	started chan struct{}
	once    sync.Once
}

func (r *signaledReader) Read(p []byte) (int, error) {
	r.once.Do(func() { close(r.started) })
	return r.Reader.Read(p)
}

func TestSlowReportBodyDoesNotOccupyDecoder(t *testing.T) {
	limits := generousReportLimits()
	limits.ConcurrentDecodes = 1
	f := reportSetup(t, defaultRegistrationSettings(), limits, nil)
	f.seed(t, testSecret(1))
	f.seed(t, testSecret(2))
	reader, pipe := io.Pipe()
	defer pipe.Close()
	body := &signaledReader{Reader: reader, started: make(chan struct{})}
	const day = "2026-11-01"
	req, err := http.NewRequest(http.MethodPut, f.server.URL+"/v1/clients/report/"+day, body)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+testSecret(1))
	// net/http starts the client body when the server first reads it.
	req.Header.Set("Expect", "100-continue")
	transport := &http.Transport{ExpectContinueTimeout: 15 * time.Second}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, Timeout: 9 * time.Second}
	done := make(chan struct{})
	var status int
	var requestErr error
	go func() {
		defer close(done)
		response, err := client.Do(req)
		requestErr = err
		if err == nil {
			status = response.StatusCode
			response.Body.Close()
		}
	}()
	select {
	case <-body.started:
	case <-done:
		t.Fatalf("request rejected before body: %d %v", status, requestErr)
	case <-time.After(3 * time.Second):
		t.Fatal("server did not start reading body")
	}
	expectRevision(t, f.report(t, day, testSecret(2), reportJSON, nil), 200, "1")
	const wait = 8 * time.Second // client timeout is 9s; the server should answer after its 5s body deadline
	select {
	case <-done:
	case <-time.After(wait):
		// Unblock the client's body read before waiting for the request goroutine;
		// otherwise a regressed deadline would leave this test hanging.
		pipe.CloseWithError(errors.New("slow body test timed out"))
		select {
		case <-done:
		case <-time.After(3 * time.Second):
			t.Fatal("slow body request did not finish after closing the pipe")
		}
		t.Fatalf("slow body: request did not finish within %s", wait)
	}
	if requestErr != nil || status != http.StatusRequestTimeout {
		t.Fatalf("slow body: got %d %v, want 408", status, requestErr)
	}
}

func TestHTTPRejectsContradictoryMetricsWithoutReplacingSnapshot(t *testing.T) {
	f := reportSetup(t, defaultRegistrationSettings(), generousReportLimits(), nil)
	secret := testSecret(1)
	f.seed(t, secret)
	const day = "2026-11-01"
	expectRevision(t, f.report(t, day, secret, reportJSON, nil), 200, "1")
	next := strings.Replace(reportJSON, `"revision":"1"`, `"revision":"2"`, 1)
	for _, invalid := range []string{
		strings.Replace(next, `"ttft_avg_ms":null,"ttft_samples":"0"`, `"ttft_avg_ms":0,"ttft_samples":"2"`, 1),
		strings.Replace(next, `"success_count":"1"`, `"success_count":"3"`, 1),
		strings.Replace(next, `"total_tokens":"10"`, `"total_tokens":"10000000000001"`, 1),
	} {
		requireHTTPError(t, f.report(t, day, secret, invalid, nil), 422, "invalid_report")
	}
	expectRevision(t, f.report(t, day, secret, reportJSON, nil), 200, "1")
}
