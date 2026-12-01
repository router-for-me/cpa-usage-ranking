package httpserver

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"mime"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"cpa-usage-ranking/internal/admin"
	"cpa-usage-ranking/internal/models"
	"cpa-usage-ranking/internal/network"
	"cpa-usage-ranking/internal/registration"
	"cpa-usage-ranking/internal/reports"
	"github.com/gin-gonic/gin"
)

const adminCookie = "ranking_admin"

// ModelRefresher 为管理后台提供手动同步模型目录能力。
type ModelRefresher interface {
	RefreshEnabled() bool
	Refresh(context.Context) (models.RefreshResult, error)
}

type AdminHTTPOptions struct {
	AllowLocalHTTP bool
	TrustedProxies []string
	GroupIPv6By64  bool
	RequestRefresh func()
	Models         ModelRefresher
}

type adminHTTP struct {
	service *admin.Service
	options AdminHTTPOptions
	limiter *registration.RequestLimiter
	logger  *slog.Logger
}

// MountAdmin always exposes only safe enable/session state when disabled.
func MountAdmin(router *gin.Engine, service *admin.Service, frontend *Frontend, logger *slog.Logger, options AdminHTTPOptions) error {
	limiter, err := registration.NewRequestLimiter(registration.RequestLimits{SourceRequests: 5, GlobalRequests: 2000, Window: time.Minute, MaxSources: 4096}, nil)
	if err != nil {
		return err
	}
	h := &adminHTTP{service: service, options: options, limiter: limiter, logger: logger}
	router.GET("/v1/admin/session", h.status)
	if service == nil {
		return nil
	}
	router.POST("/v1/admin/session", h.sameOrigin, h.login)
	router.DELETE("/v1/admin/session", h.sameOrigin, h.authorize, h.csrf, h.logout)
	router.GET("/v1/admin/users", h.authorize, h.users)
	router.PUT("/v1/admin/users/:id/ban", h.sameOrigin, h.authorize, h.csrf, h.ban)
	router.PUT("/v1/admin/users/:id/ranking-visibility", h.sameOrigin, h.authorize, h.csrf, h.rankingVisibility)
	router.GET("/v1/admin/accounts", h.authorize, h.ownerOnly, h.accounts)
	router.POST("/v1/admin/accounts", h.sameOrigin, h.authorize, h.ownerOnly, h.csrf, h.createAccount)
	router.DELETE("/v1/admin/accounts/:id", h.sameOrigin, h.authorize, h.ownerOnly, h.csrf, h.deleteAccount)
	router.POST("/v1/admin/models/refresh", h.sameOrigin, h.authorize, h.csrf, h.refreshModels)
	if frontend != nil {
		redirect := func(target string) gin.HandlerFunc {
			return func(c *gin.Context) {
				c.Header("Location", target)
				c.Status(http.StatusFound)
			}
		}
		for _, root := range []string{"/admin", "/admin/"} {
			router.GET(root, redirect("/admin/leaderboards"))
			router.HEAD(root, redirect("/admin/leaderboards"))
		}
		for _, path := range []string{"/admin/login", "/admin/leaderboards", "/admin/accounts", "/admin/users"} {
			router.GET(path, func(c *gin.Context) { frontend.serveIndex(c) })
			router.HEAD(path, func(c *gin.Context) { frontend.serveIndex(c) })
			router.GET(path+"/", redirect(path))
			router.HEAD(path+"/", redirect(path))
		}
	}
	return nil
}

func (h *adminHTTP) status(c *gin.Context) {
	if h.service == nil {
		c.JSON(http.StatusOK, gin.H{"enabled": false, "authenticated": false})
		return
	}
	token, _ := c.Cookie(h.cookieName(c.Request))
	session, err := h.service.Lookup(c.Request.Context(), token)
	if err != nil {
		if errors.Is(err, admin.ErrSession) {
			c.JSON(http.StatusOK, gin.H{"enabled": true, "authenticated": false})
			return
		}
		writeError(c, http.StatusInternalServerError, "internal_error", "Internal server error")
		return
	}
	c.JSON(http.StatusOK, gin.H{"enabled": true, "authenticated": true, "user": session.Identity, "csrf_token": session.CSRF, "expires_at": session.ExpiresAt, "models_refresh_enabled": h.modelsRefreshEnabled()})
}

func (h *adminHTTP) modelsRefreshEnabled() bool {
	return h.options.Models != nil && h.options.Models.RefreshEnabled()
}

func (h *adminHTTP) refreshModels(c *gin.Context) {
	if !h.modelsRefreshEnabled() {
		writeError(c, http.StatusConflict, "models_refresh_disabled", "Model catalog remote refresh is not configured")
		return
	}
	res, err := h.options.Models.Refresh(c.Request.Context())
	if err != nil {
		switch {
		case errors.Is(err, models.ErrRefreshDisabled):
			writeError(c, http.StatusConflict, "models_refresh_disabled", "Model catalog remote refresh is not configured")
		case errors.Is(err, models.ErrUpstreamUnavailable):
			h.logger.Warn("admin action failed", "actor", adminIdentity(c).ID, "action", "refresh_models", "result", "upstream_unavailable")
			writeError(c, http.StatusBadGateway, "models_upstream_unavailable", "Unable to reach model catalog upstream")
		case errors.Is(err, models.ErrUpstreamInvalid):
			h.logger.Warn("admin action failed", "actor", adminIdentity(c).ID, "action", "refresh_models", "result", "upstream_invalid")
			writeError(c, http.StatusBadGateway, "models_upstream_invalid", "Model catalog upstream returned invalid content")
		case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded), errors.Is(err, reports.ErrWriterClosed):
			c.Header("Retry-After", "1")
			writeError(c, http.StatusServiceUnavailable, "models_refresh_unavailable", "Model catalog refresh temporarily unavailable")
		default:
			h.adminError(c, err)
		}
		return
	}
	h.logger.Info("admin action", "actor", adminIdentity(c).ID, "action", "refresh_models", "updated", res.Updated, "model_count", res.ModelCount, "result", "ok")
	c.JSON(http.StatusOK, gin.H{
		"updated":     res.Updated,
		"model_count": res.ModelCount,
		"updated_at":  res.UpdatedAt.UTC().Format(time.RFC3339),
	})
}

func (h *adminHTTP) login(c *gin.Context) {
	source, err := network.RegistrationSource(c, h.options.GroupIPv6By64)
	if err != nil {
		writeError(c, http.StatusBadRequest, "invalid_request", "Invalid request")
		return
	}
	if err := h.limiter.Admit(source); err != nil {
		var limited *registration.LimitError
		if errors.As(err, &limited) {
			c.Header("Retry-After", strconv.FormatInt(limited.RetryAfterSeconds(), 10))
		}
		writeError(c, http.StatusTooManyRequests, "login_limited", "Too many login attempts; retry later")
		return
	}
	var input struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	if !decodeAdmin(c, &input) {
		return
	}
	token, session, err := h.service.Login(c.Request.Context(), input.Username, input.Password)
	if err != nil {
		if errors.Is(err, admin.ErrCredentials) {
			writeError(c, http.StatusUnauthorized, "invalid_credentials", "Invalid username or password")
			return
		}
		writeError(c, http.StatusServiceUnavailable, "login_unavailable", "Login temporarily unavailable")
		return
	}
	if old, _ := c.Cookie(h.cookieName(c.Request)); old != "" {
		h.service.Logout(old)
	}
	h.cookie(c, token, int(admin.SessionTTL/time.Second))
	h.logger.Info("admin action", "actor", session.Identity.ID, "action", "login", "result", "ok")
	c.JSON(http.StatusOK, gin.H{"enabled": true, "authenticated": true, "user": session.Identity, "csrf_token": session.CSRF, "expires_at": session.ExpiresAt, "models_refresh_enabled": h.modelsRefreshEnabled()})
}

func (h *adminHTTP) cookieName(r *http.Request) string {
	if !h.options.AllowLocalHTTP || h.isHTTPS(r) {
		return "__Host-" + adminCookie
	}
	return adminCookie
}

func (h *adminHTTP) cookie(c *gin.Context, token string, maxAge int) {
	name := h.cookieName(c.Request)
	http.SetCookie(c.Writer, &http.Cookie{Name: name, Value: token, Path: "/", MaxAge: maxAge, HttpOnly: true, Secure: name != adminCookie, SameSite: http.SameSiteStrictMode})
}

func (h *adminHTTP) authorize(c *gin.Context) {
	token, _ := c.Cookie(h.cookieName(c.Request))
	session, err := h.service.Lookup(c.Request.Context(), token)
	if err != nil {
		if errors.Is(err, admin.ErrSession) {
			writeError(c, http.StatusUnauthorized, "session_required", "Administrator login required")
			return
		}
		writeError(c, http.StatusInternalServerError, "internal_error", "Internal server error")
		return
	}
	c.Set("admin_session", session)
	c.Next()
}

func (h *adminHTTP) csrf(c *gin.Context) {
	session := c.MustGet("admin_session").(admin.Session)
	if !admin.ValidCSRF(session, c.GetHeader("X-CSRF-Token")) {
		writeError(c, http.StatusForbidden, "csrf_required", "Invalid CSRF token")
		return
	}
	c.Next()
}

func (h *adminHTTP) logout(c *gin.Context) {
	token, _ := c.Cookie(h.cookieName(c.Request))
	h.service.Logout(token)
	h.cookie(c, "", -1)
	c.Status(http.StatusNoContent)
}

// Only explicitly trusted proxy peers may assert HTTPS or X-Forwarded-Host.
// When AllowLocalHTTP is enabled for local or container HTTP testing, non-HTTPS
// requests use scheme "http" while keeping strict same-origin, non-cross-site, and CSRF checks.
func (h *adminHTTP) sameOrigin(c *gin.Context) {
	scheme := "https"
	secure := h.isHTTPS(c.Request)
	expectedHost := c.Request.Host
	if isTrustedPeer(c.Request.RemoteAddr, h.options.TrustedProxies) {
		if forwardedHost, ok := singleForwardedHost(c.Request.Header.Values("X-Forwarded-Host")); ok {
			expectedHost = forwardedHost
		}
	}
	if !secure {
		if h.options.AllowLocalHTTP {
			scheme = "http"
		} else {
			writeError(c, http.StatusForbidden, "https_required", "HTTPS required")
			return
		}
	}
	if !originMatches(c.GetHeader("Origin"), scheme, expectedHost) || c.GetHeader("Sec-Fetch-Site") == "cross-site" {
		writeError(c, http.StatusForbidden, "same_origin_required", "Same-origin request required")
		return
	}
	c.Next()
}

func isTrustedPeer(remoteAddr string, trusted []string) bool {
	peer, _, _ := net.SplitHostPort(remoteAddr)
	ip := net.ParseIP(peer)
	if ip == nil {
		return false
	}
	for _, entry := range trusted {
		if entryIP := net.ParseIP(entry); entryIP != nil && ip.Equal(entryIP) {
			return true
		}
		if _, block, err := net.ParseCIDR(entry); err == nil && block.Contains(ip) {
			return true
		}
	}
	return false
}

func (h *adminHTTP) isHTTPS(r *http.Request) bool {
	if r.TLS != nil {
		return true
	}
	if !isTrustedPeer(r.RemoteAddr, h.options.TrustedProxies) {
		return false
	}
	values := r.Header.Values("X-Forwarded-Proto")
	if len(values) == 0 {
		return false
	}
	last := values[len(values)-1]
	return strings.EqualFold(strings.TrimSpace(last[strings.LastIndexByte(last, ',')+1:]), "https")
}

func singleForwardedHost(values []string) (string, bool) {
	if len(values) != 1 {
		return "", false
	}
	host := strings.TrimSpace(values[0])
	if host == "" || strings.ContainsAny(host, ",/\\@?# \t\r\n") {
		return "", false
	}
	u, err := url.Parse("http://" + host)
	if err != nil || u.Host != host || u.Hostname() == "" || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
		return "", false
	}
	if port := u.Port(); port != "" {
		if _, err := strconv.ParseUint(port, 10, 16); err != nil {
			return "", false
		}
	}
	return host, true
}

func normalizeHostForScheme(host, scheme string) (string, bool) {
	host = strings.TrimSpace(host)
	if host == "" || strings.ContainsAny(host, "/\\@?# \t\r\n") {
		return "", false
	}
	u, err := url.Parse(scheme + "://" + host)
	if err != nil || u.Host != host || u.Hostname() == "" || u.User != nil || u.Path != "" {
		return "", false
	}
	hostname := strings.ToLower(u.Hostname())
	port := u.Port()
	if (scheme == "https" && port == "443") || (scheme == "http" && port == "80") {
		port = ""
	}
	if strings.ContainsRune(hostname, ':') {
		hostname = "[" + hostname + "]"
	}
	if port != "" {
		return hostname + ":" + port, true
	}
	return hostname, true
}

func originMatches(origin, scheme, expectedHost string) bool {
	if origin == "" || strings.ContainsAny(origin, " \t\r\n?#\\") {
		return false
	}
	u, err := url.Parse(origin)
	if err != nil || !strings.EqualFold(u.Scheme, scheme) || u.Host == "" || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
		return false
	}
	gotHost, ok1 := normalizeHostForScheme(u.Host, scheme)
	wantHost, ok2 := normalizeHostForScheme(expectedHost, scheme)
	return ok1 && ok2 && gotHost == wantHost
}

func decodeAdmin(c *gin.Context, input any) bool {
	if ct := strings.TrimSpace(c.GetHeader("Content-Type")); ct != "" {
		media, _, err := mime.ParseMediaType(ct)
		if err != nil || media != "application/json" {
			writeError(c, http.StatusUnsupportedMediaType, "json_required", "JSON required")
			return false
		}
	}
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 4096)
	decoder := json.NewDecoder(c.Request.Body)
	if decoder.Decode(input) != nil || decoder.Decode(new(any)) != io.EOF {
		writeError(c, http.StatusBadRequest, "invalid_request", "Invalid request")
		return false
	}
	return true
}
