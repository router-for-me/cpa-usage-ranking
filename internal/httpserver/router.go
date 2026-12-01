// Package httpserver owns HTTP routing and serving boundaries.
package httpserver

import (
	"context"
	"log/slog"
	"net/http"

	"cpa-usage-ranking/internal/buildinfo"
	"cpa-usage-ranking/internal/network"
	"github.com/gin-gonic/gin"
)

// NewRouter exposes liveness without claiming unfinished business readiness.
func NewRouter(logger *slog.Logger) *gin.Engine {
	return NewRouterWithReadiness(logger, nil)
}

// NewRouterWithReadiness 接入内部就绪检查；不在请求路径中构建缓存。
func NewRouterWithReadiness(logger *slog.Logger, ready func(context.Context) bool) *gin.Engine {
	return NewRouterWithClientLimit(logger, ready, network.DefaultClientAuthRequestsPerSecond)
}

func NewRouterWithClientLimit(logger *slog.Logger, ready func(context.Context) bool, sourceRequestsPerSecond int) *gin.Engine {
	router := gin.New()
	router.HandleMethodNotAllowed = true
	router.RedirectTrailingSlash = false
	router.RedirectFixedPath = false
	if err := router.SetTrustedProxies(nil); err != nil {
		panic(err)
	}
	router.Use(func(c *gin.Context) {
		c.Header("Cache-Control", "no-store")
		c.Header("X-Content-Type-Options", "nosniff")
		c.Next()
	}, func(c *gin.Context) {
		defer func() {
			if recover() != nil {
				// 不打印 panic 值、请求头或正文，避免异常路径泄漏接入凭据。
				logger.Error("http handler panicked")
				if c.Writer.Written() {
					// 已开始的响应无法安全改写为 JSON 错误，让 net/http 中断连接。
					panic(http.ErrAbortHandler)
				}
				writeError(c, http.StatusInternalServerError, "internal_error", "Internal server error")
			}
		}()
		c.Next()
	}, clientRequestAdmission(sourceRequestsPerSecond))
	// 存活探针为匿名公开接口：仅报告版本与提交，便于核对部署；
	// 不暴露提交时间、Go 运行时或平台等可辅助指纹识别的细节（这些仅写入启动日志）。
	info := buildinfo.Get()
	health := healthBody{Status: "ok", Version: info.Version, Commit: info.Commit}
	healthz := func(c *gin.Context) {
		writeJSON(c, http.StatusOK, health)
	}
	readyz := func(c *gin.Context) {
		if ready != nil && ready(c.Request.Context()) {
			writeJSON(c, http.StatusOK, gin.H{"status": "ready"})
			return
		}
		writeJSON(c, http.StatusServiceUnavailable, gin.H{"status": "not_ready", "reason": "initializing_or_unavailable"})
	}
	router.GET("/healthz", healthz)
	router.HEAD("/healthz", healthz)
	router.GET("/readyz", readyz)
	router.HEAD("/readyz", readyz)
	router.NoRoute(func(c *gin.Context) {
		c.Header("Referrer-Policy", "no-referrer")
		writeError(c, http.StatusNotFound, "not_found", "Not found")
	})
	router.NoMethod(func(c *gin.Context) {
		writeError(c, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
	})
	return router
}

type healthBody struct {
	Status  string `json:"status"`
	Version string `json:"version"`
	Commit  string `json:"commit"`
}

// mountExact mounts a route directly without trailing-slash redirects.
func mountExact(router *gin.Engine, method, path string, handlers ...gin.HandlerFunc) {
	router.Handle(method, path, handlers...)
}

// setPublicReadCORS 仅向匿名公开只读路由写入跨站只读响应头。
func setPublicReadCORS(c *gin.Context) {
	c.Header("Access-Control-Allow-Origin", "*")
	c.Header("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
	c.Header("Access-Control-Allow-Headers", "Accept, If-None-Match, Cache-Control")
	c.Header("Access-Control-Expose-Headers", "ETag, Retry-After")
}

func writeJSON(c *gin.Context, status int, payload any) {
	if c.Request.Method == http.MethodHead {
		c.Header("Content-Type", "application/json; charset=utf-8")
		c.Status(status)
		return
	}
	c.JSON(status, payload)
}

func writeError(c *gin.Context, status int, code, message string) {
	if c.Request.Method == http.MethodHead {
		c.Header("Content-Type", "application/json; charset=utf-8")
		c.AbortWithStatus(status)
		return
	}
	c.AbortWithStatusJSON(status, gin.H{"error": gin.H{"code": code, "message": message}})
}
