package test

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"cpa-usage-ranking/internal/admin"
	"cpa-usage-ranking/internal/httpserver"
	"cpa-usage-ranking/internal/models"
	"cpa-usage-ranking/internal/reports"
	"cpa-usage-ranking/internal/storage"
	"github.com/gin-gonic/gin"
)

func adminRouter(t *testing.T, enabled bool, options httpserver.AdminHTTPOptions) http.Handler {
	t.Helper()
	gin.SetMode(gin.TestMode)
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	router := httpserver.NewRouter(logger)
	var service *admin.Service
	if enabled {
		var err error
		service, err = admin.New(admin.Owner{Username: "owner", Password: "isolated-test-password"}, nil)
		if err != nil {
			t.Fatal(err)
		}
	}
	if err := httpserver.MountAdmin(router, service, nil, logger, options); err != nil {
		t.Fatal(err)
	}
	return router
}

func adminCall(router http.Handler, method, path, body, cookie, csrf, origin string, secure bool) *httptest.ResponseRecorder {
	request := httptest.NewRequest(method, "https://ranking.test"+path, strings.NewReader(body))
	request.RemoteAddr = "127.0.0.1:1234"
	request.Header.Set("Content-Type", "application/json")
	if origin != "" {
		request.Header.Set("Origin", origin)
	}
	if cookie != "" {
		request.Header.Set("Cookie", cookie)
	}
	if csrf != "" {
		request.Header.Set("X-CSRF-Token", csrf)
	}
	if secure {
		request.TLS = &tls.ConnectionState{}
	} else {
		request.TLS = nil
	}
	response := httptest.NewRecorder()
	router.ServeHTTP(response, request)
	return response
}

func TestAdminDisabledAndAuthentication(t *testing.T) {
	disabled := adminRouter(t, false, httpserver.AdminHTTPOptions{})
	status := adminCall(disabled, "GET", "/v1/admin/session", "", "", "", "", false)
	if status.Code != 200 || strings.Contains(status.Body.String(), "user") || !strings.Contains(status.Body.String(), `"enabled":false`) {
		t.Fatal(status.Body.String())
	}
	for _, path := range []string{"/admin/login", "/admin/leaderboards", "/v1/admin/users"} {
		if got := adminCall(disabled, "GET", path, "", "", "", "", false).Code; got != 404 {
			t.Fatalf("disabled %s: %d", path, got)
		}
	}
	router := adminRouter(t, true, httpserver.AdminHTTPOptions{})
	body := `{"username":"owner","password":"isolated-test-password"}`
	if got := adminCall(router, "POST", "/v1/admin/session", body, "", "", "https://evil.test", true).Code; got != 403 {
		t.Fatal(got)
	}
	if got := adminCall(router, "POST", "/v1/admin/session", body, "", "", "", true).Code; got != 403 {
		t.Fatal(got)
	}
	if got := adminCall(router, "POST", "/v1/admin/session", body, "", "", "https://ranking.test", false).Code; got != 403 {
		t.Fatal("plaintext accepted")
	}
	wrong := adminCall(router, "POST", "/v1/admin/session", `{"username":"missing","password":"wrong"}`, "", "", "https://ranking.test", true)
	if wrong.Code != 401 || strings.Contains(wrong.Body.String(), "missing") {
		t.Fatal(wrong.Body.String())
	}
	logged := adminCall(router, "POST", "/v1/admin/session", body, "", "", "https://ranking.test", true)
	if logged.Code != 200 {
		t.Fatal(logged.Body.String())
	}
	cookies := logged.Result().Cookies()
	if len(cookies) != 1 || !cookies[0].HttpOnly || !cookies[0].Secure || cookies[0].SameSite != http.SameSiteStrictMode || cookies[0].MaxAge != 28800 || cookies[0].Path != "/" {
		t.Fatal("unsafe cookie")
	}
	cookie := cookies[0].Name + "=" + cookies[0].Value
	var session struct {
		CSRF string `json:"csrf_token"`
	}
	if err := json.Unmarshal(logged.Body.Bytes(), &session); err != nil || session.CSRF == "" {
		t.Fatal(err)
	}
	if got := adminCall(router, "DELETE", "/v1/admin/session", "{}", cookie, "", "https://ranking.test", true).Code; got != 403 {
		t.Fatal("missing csrf accepted")
	}
	if got := adminCall(router, "DELETE", "/v1/admin/session", "{}", cookie, session.CSRF, "https://ranking.test", true).Code; got != 204 {
		t.Fatal(got)
	}
	state := adminCall(router, "GET", "/v1/admin/session", "", cookie, "", "", true)
	if strings.Contains(state.Body.String(), `"authenticated":true`) || strings.Contains(state.Body.String(), "csrf_token") {
		t.Fatal("logout retained identity")
	}
	request := httptest.NewRequest("DELETE", "https://ranking.test/v1/admin/session", bytes.NewBufferString("{}"))
	request.Header.Set("Origin", "https://ranking.test")
	request.Header.Set("Authorization", "Bearer client-secret-not-a-session")
	response := httptest.NewRecorder()
	router.ServeHTTP(response, request)
	if response.Code != 401 {
		t.Fatal("bearer authorized administration", response.Code)
	}
}

func TestAdminLoginLimitsAndFlexibleJSON(t *testing.T) {
	router := adminRouter(t, true, httpserver.AdminHTTPOptions{})
	// 未知字段应被静默忽略（此处因密码错误返回 401 且计入单来源限流）。
	for range 5 {
		if got := adminCall(router, "POST", "/v1/admin/session", `{"username":"owner","password":"wrong","extra":true}`, "", "", "https://ranking.test", true).Code; got != 401 {
			t.Fatal(got)
		}
	}
	limited := adminCall(router, "POST", "/v1/admin/session", `{}`, "", "", "https://ranking.test", true)
	if limited.Code != 429 || limited.Header().Get("Retry-After") == "" {
		t.Fatal("not limited")
	}
	// Login counters are independent of public registration counters.
	if limited.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("cached management response")
	}

	// 允许省略 Content-Type，但显式非 application/json 仍返回 415。
	fresh := adminRouter(t, true, httpserver.AdminHTTPOptions{})
	noCT := httptest.NewRequest(http.MethodPost, "https://ranking.test/v1/admin/session", strings.NewReader(`{"username":"owner","password":"isolated-test-password"}`))
	noCT.RemoteAddr = "127.0.0.1:1234"
	noCT.Header.Set("Origin", "https://ranking.test")
	noCT.TLS = &tls.ConnectionState{}
	noCTRec := httptest.NewRecorder()
	fresh.ServeHTTP(noCTRec, noCT)
	if noCTRec.Code != http.StatusOK {
		t.Fatalf("omitted Content-Type rejected: %d %s", noCTRec.Code, noCTRec.Body.String())
	}
	badCT := httptest.NewRequest(http.MethodPost, "https://ranking.test/v1/admin/session", strings.NewReader(`{"username":"owner","password":"isolated-test-password"}`))
	badCT.RemoteAddr = "127.0.0.1:1234"
	badCT.Header.Set("Origin", "https://ranking.test")
	badCT.Header.Set("Content-Type", "text/plain")
	badCT.TLS = &tls.ConnectionState{}
	badCTRec := httptest.NewRecorder()
	fresh.ServeHTTP(badCTRec, badCT)
	if badCTRec.Code != http.StatusUnsupportedMediaType {
		t.Fatalf("non-JSON Content-Type accepted: %d", badCTRec.Code)
	}
}

func TestAdminTrustedHTTPSAndLocalException(t *testing.T) {
	for _, scenario := range []struct {
		trusted                            []string
		allow                              bool
		peer, host, fwdHost, origin, proto string
		want                               int
	}{
		{peer: "192.0.2.2:1", host: "ranking.test", origin: "https://ranking.test", proto: "https", want: 403},
		{trusted: []string{"192.0.2.0/24"}, peer: "192.0.2.2:1", host: "ranking.test", origin: "https://ranking.test", proto: "https", want: 200},
		// 多层反代 X-Forwarded-Proto 取逗号末段且不区分大小写，默认端口与大小写 Host 归一化。
		{trusted: []string{"192.0.2.0/24"}, peer: "192.0.2.2:1", host: "internal:8080", fwdHost: "Ranking.Test:443", origin: "https://ranking.test", proto: "http, HTTPS", want: 200},
		{trusted: []string{"192.0.2.0/24"}, peer: "192.0.2.2:1", host: "ranking.test", origin: "https://ranking.test", proto: "HTTPS, http", want: 403},
		{trusted: []string{"192.0.2.0/24"}, peer: "192.0.2.2:1", host: "ranking.test", origin: "https://RANKING.TEST:443", proto: "https", want: 200},
		// 多值或非法 X-Forwarded-Host 不采信，回退至 Host。
		{trusted: []string{"192.0.2.0/24"}, peer: "192.0.2.2:1", host: "ranking.test", fwdHost: "a.test, b.test", origin: "https://a.test", proto: "https", want: 403},
		{peer: "192.0.2.2:1", host: "internal:8080", fwdHost: "ranking.test", origin: "https://ranking.test", proto: "https", want: 403},
		{allow: true, peer: "127.0.0.1:1", host: "127.0.0.1:4188", origin: "http://127.0.0.1:4188", want: 200},
		{allow: true, peer: "127.0.0.1:1", host: "localhost:80", origin: "http://LOCALHOST", want: 200},
		{allow: true, peer: "192.0.2.2:1", host: "127.0.0.1:4188", origin: "http://127.0.0.1:4188", want: 200},
		{allow: true, peer: "127.0.0.1:1", host: "public.test", origin: "http://public.test", want: 200},
		{allow: true, peer: "192.0.2.2:1", host: "public.test", origin: "http://evil.test", want: 403},
	} {
		router := adminRouter(t, true, httpserver.AdminHTTPOptions{AllowLocalHTTP: scenario.allow, TrustedProxies: scenario.trusted})
		request := httptest.NewRequest("POST", "http://"+scenario.host+"/v1/admin/session", strings.NewReader(`{"username":"owner","password":"isolated-test-password"}`))
		request.RemoteAddr = scenario.peer
		request.Header.Set("Origin", scenario.origin)
		request.Header.Set("X-Forwarded-Proto", scenario.proto)
		if scenario.fwdHost != "" {
			request.Header.Set("X-Forwarded-Host", scenario.fwdHost)
		}
		request.Header.Set("Content-Type", "application/json")
		response := httptest.NewRecorder()
		router.ServeHTTP(response, request)
		if response.Code != scenario.want {
			t.Fatalf("%+v: %d %s", scenario, response.Code, response.Body.String())
		}
		if response.Code == 200 {
			cookie := response.Result().Cookies()[0]
			secure := strings.HasPrefix(scenario.origin, "https://")
			wantName := "ranking_admin"
			if secure {
				wantName = "__Host-" + wantName
			}
			if cookie.Secure != secure || cookie.Name != wantName || cookie.Path != "/" || cookie.Domain != "" {
				t.Fatal("cookie security mismatch")
			}
		}
	}
}

func TestAdminFrontendRootAndTrailingSlashRedirects(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "index.html"), []byte("<!doctype html><html><body>ok</body></html>"), 0600); err != nil {
		t.Fatal(err)
	}
	frontend, err := httpserver.OpenFrontend(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer frontend.Close()

	gin.SetMode(gin.TestMode)
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	service, err := admin.New(admin.Owner{Username: "owner", Password: "isolated-test-password"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	router := httpserver.NewRouter(logger)
	frontend.Mount(router)
	if err := httpserver.MountAdmin(router, service, frontend, logger, httpserver.AdminHTTPOptions{}); err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		method string
		path   string
		target string
	}{
		{http.MethodGet, "/admin", "/admin/leaderboards"},
		{http.MethodHead, "/admin", "/admin/leaderboards"},
		{http.MethodGet, "/admin/", "/admin/leaderboards"},
		{http.MethodHead, "/admin/", "/admin/leaderboards"},
		{http.MethodGet, "/admin/login/", "/admin/login"},
		{http.MethodHead, "/admin/login/", "/admin/login"},
		{http.MethodGet, "/admin/leaderboards/", "/admin/leaderboards"},
		{http.MethodGet, "/admin/accounts/", "/admin/accounts"},
		{http.MethodGet, "/admin/users/", "/admin/users"},
	} {
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(tc.method, tc.path, nil))
		if rec.Code != http.StatusFound || rec.Header().Get("Location") != tc.target || rec.Body.Len() != 0 {
			t.Fatalf("%s %s: status=%d loc=%q body=%q", tc.method, tc.path, rec.Code, rec.Header().Get("Location"), rec.Body.String())
		}
	}
	// 管理后台未启用时 /admin 仍应返回 404，不暴露后台重定向。
	disabledRouter := httpserver.NewRouter(logger)
	frontend.Mount(disabledRouter)
	if err := httpserver.MountAdmin(disabledRouter, nil, frontend, logger, httpserver.AdminHTTPOptions{}); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"/admin", "/admin/", "/admin/users/"} {
		rec := httptest.NewRecorder()
		disabledRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if rec.Code != http.StatusNotFound {
			t.Fatalf("disabled %s: status=%d", path, rec.Code)
		}
	}
}

type stubModelRefresher struct {
	enabled bool
	result  models.RefreshResult
	err     error
	calls   int
}

func (s *stubModelRefresher) RefreshEnabled() bool { return s.enabled }

func (s *stubModelRefresher) Refresh(context.Context) (models.RefreshResult, error) {
	s.calls++
	return s.result, s.err
}

func TestAdminModelsRefreshEndpointAndSessionFlag(t *testing.T) {
	gin.SetMode(gin.TestMode)
	ctx := context.Background()
	db, err := storage.Open(ctx, filepath.Join(t.TempDir(), "admin-models.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := storage.InitSchema(ctx, db.Writer); err != nil {
		t.Fatal(err)
	}

	service, err := admin.New(admin.Owner{Username: "owner", Password: "isolated-test-password"}, db)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.CreateAccount(ctx, admin.Identity{ID: "owner", Username: "owner", Owner: true}, "staff", "staff-isolated-password"); err != nil {
		t.Fatal(err)
	}

	stub := &stubModelRefresher{
		enabled: true,
		result:  models.RefreshResult{Updated: true, ModelCount: 133, UpdatedAt: time.Date(2026, 11, 30, 10, 0, 0, 0, time.UTC)},
	}
	var logs bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&logs, nil))
	router := httpserver.NewRouter(logger)
	if err := httpserver.MountAdmin(router, service, nil, logger, httpserver.AdminHTTPOptions{Models: stub}); err != nil {
		t.Fatal(err)
	}

	// 未登录 session 响应保持不变，不暴露 models_refresh_enabled。
	anon := adminCall(router, "GET", "/v1/admin/session", "", "", "", "", true)
	if anon.Code != http.StatusOK || strings.Contains(anon.Body.String(), "models_refresh_enabled") {
		t.Fatalf("unexpected anonymous session: %d %s", anon.Code, anon.Body.String())
	}

	// 普通管理员登录后可看到 models_refresh_enabled: true，并可无正文调用 POST /v1/admin/models/refresh。
	loginRec := adminCall(router, "POST", "/v1/admin/session", `{"username":"staff","password":"staff-isolated-password"}`, "", "", "https://ranking.test", true)
	if loginRec.Code != http.StatusOK {
		t.Fatalf("staff login: %d %s", loginRec.Code, loginRec.Body.String())
	}
	var loginSession struct {
		CSRF                 string `json:"csrf_token"`
		ModelsRefreshEnabled bool   `json:"models_refresh_enabled"`
	}
	if err := json.Unmarshal(loginRec.Body.Bytes(), &loginSession); err != nil || !loginSession.ModelsRefreshEnabled || loginSession.CSRF == "" {
		t.Fatalf("unexpected login session: %+v %s", loginSession, loginRec.Body.String())
	}
	cookie := loginRec.Result().Cookies()[0].Name + "=" + loginRec.Result().Cookies()[0].Value

	getSession := adminCall(router, "GET", "/v1/admin/session", "", cookie, "", "", true)
	if getSession.Code != http.StatusOK || !strings.Contains(getSession.Body.String(), `"models_refresh_enabled":true`) {
		t.Fatalf("GET session missing models_refresh_enabled: %d %s", getSession.Code, getSession.Body.String())
	}

	// 安全边界：缺 Origin、缺 CSRF、Bearer 均被拒绝。
	if got := adminCall(router, "POST", "/v1/admin/models/refresh", "", cookie, loginSession.CSRF, "", true).Code; got != http.StatusForbidden {
		t.Fatalf("missing origin: %d", got)
	}
	if got := adminCall(router, "POST", "/v1/admin/models/refresh", "", cookie, "", "https://ranking.test", true).Code; got != http.StatusForbidden {
		t.Fatalf("missing csrf: %d", got)
	}
	bearerReq := httptest.NewRequest(http.MethodPost, "https://ranking.test/v1/admin/models/refresh", nil)
	bearerReq.TLS = &tls.ConnectionState{}
	bearerReq.Header.Set("Origin", "https://ranking.test")
	bearerReq.Header.Set("Authorization", "Bearer client-secret-not-admin")
	bearerRec := httptest.NewRecorder()
	router.ServeHTTP(bearerRec, bearerReq)
	if bearerRec.Code != http.StatusUnauthorized {
		t.Fatalf("bearer token status: %d", bearerRec.Code)
	}

	// 不传 Content-Type 且无请求体，正常返回 200 并打印审计日志。
	refreshReq := httptest.NewRequest(http.MethodPost, "https://ranking.test/v1/admin/models/refresh", nil)
	refreshReq.TLS = &tls.ConnectionState{}
	refreshReq.Header.Set("Origin", "https://ranking.test")
	refreshReq.Header.Set("Cookie", cookie)
	refreshReq.Header.Set("X-CSRF-Token", loginSession.CSRF)
	refreshRec := httptest.NewRecorder()
	router.ServeHTTP(refreshRec, refreshReq)
	if refreshRec.Code != http.StatusOK || refreshRec.Header().Get("Cache-Control") != "no-store" || refreshRec.Header().Get("Access-Control-Allow-Origin") != "" {
		t.Fatalf("refresh 200: %d headers=%+v body=%s", refreshRec.Code, refreshRec.Header(), refreshRec.Body.String())
	}
	var payload struct {
		Updated    bool   `json:"updated"`
		ModelCount int    `json:"model_count"`
		UpdatedAt  string `json:"updated_at"`
	}
	if err := json.Unmarshal(refreshRec.Body.Bytes(), &payload); err != nil || !payload.Updated || payload.ModelCount != 133 || payload.UpdatedAt != "2026-11-30T10:00:00Z" {
		t.Fatalf("unexpected refresh payload: %+v %s", payload, refreshRec.Body.String())
	}
	if !strings.Contains(logs.String(), `"msg":"admin action"`) || !strings.Contains(logs.String(), `"action":"refresh_models"`) {
		t.Fatalf("missing refresh_models audit log: %s", logs.String())
	}

	// 错误码映射：502 unavailable / 502 invalid / 503 unavailable / 500 internal / 409 disabled。
	for _, tc := range []struct {
		err        error
		wantStatus int
		wantCode   string
		wantRetry  string
	}{
		{models.ErrUpstreamUnavailable, http.StatusBadGateway, "models_upstream_unavailable", ""},
		{models.ErrUpstreamInvalid, http.StatusBadGateway, "models_upstream_invalid", ""},
		{context.DeadlineExceeded, http.StatusServiceUnavailable, "models_refresh_unavailable", "1"},
		{reports.ErrWriterClosed, http.StatusServiceUnavailable, "models_refresh_unavailable", "1"},
		{errors.New("sqlite error"), http.StatusInternalServerError, "internal_error", ""},
	} {
		stub.err = tc.err
		rec := adminCall(router, "POST", "/v1/admin/models/refresh", "", cookie, loginSession.CSRF, "https://ranking.test", true)
		if rec.Code != tc.wantStatus || !strings.Contains(rec.Body.String(), `"`+tc.wantCode+`"`) || rec.Header().Get("Retry-After") != tc.wantRetry {
			t.Fatalf("error %v: status=%d retry=%q body=%s", tc.err, rec.Code, rec.Header().Get("Retry-After"), rec.Body.String())
		}
	}

	stub.enabled = false
	stub.err = nil
	disabledSession := adminCall(router, "GET", "/v1/admin/session", "", cookie, "", "", true)
	if !strings.Contains(disabledSession.Body.String(), `"models_refresh_enabled":false`) {
		t.Fatalf("expected models_refresh_enabled=false, got %s", disabledSession.Body.String())
	}
	conflictRec := adminCall(router, "POST", "/v1/admin/models/refresh", "", cookie, loginSession.CSRF, "https://ranking.test", true)
	if conflictRec.Code != http.StatusConflict || !strings.Contains(conflictRec.Body.String(), `"models_refresh_disabled"`) {
		t.Fatalf("expected 409 models_refresh_disabled, got %d %s", conflictRec.Code, conflictRec.Body.String())
	}
}
