package httpserver

import (
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"time"

	"cpa-usage-ranking/internal/network"
	"cpa-usage-ranking/internal/registration"
	"github.com/gin-gonic/gin"
)

const (
	publicReadGlobalRequestsPerMinute = 60000
	publicReadWindow                  = time.Minute
	publicReadMaxSources              = 10000
)

// PublicReadOptions 配置公开只读 API 共享的固定窗口限流器。
type PublicReadOptions struct {
	SourceRequestsPerMinute int
	GlobalRequestsPerMinute int
	Window                  time.Duration
	MaxSources              int
	Now                     func() time.Time
}

// DefaultPublicReadOptions 返回生产默认的公开只读限流参数。
func DefaultPublicReadOptions() PublicReadOptions {
	return PublicReadOptions{
		SourceRequestsPerMinute: network.DefaultPublicReadRequestsPerMinute,
		GlobalRequestsPerMinute: publicReadGlobalRequestsPerMinute,
		Window:                  publicReadWindow,
		MaxSources:              publicReadMaxSources,
	}
}

// PublicRead 为公开只读 API 提供统一的 CORS 前置与共享限流挂载能力。
type PublicRead struct {
	limiter *registration.RequestLimiter
}

// NewPublicRead 创建公开只读 API 统一中间件实例。
func NewPublicRead(options PublicReadOptions) (*PublicRead, error) {
	limiter, err := registration.NewRequestLimiter(registration.RequestLimits{
		SourceRequests: options.SourceRequestsPerMinute,
		GlobalRequests: options.GlobalRequestsPerMinute,
		Window:         options.Window,
		MaxSources:     options.MaxSources,
	}, options.Now)
	if err != nil {
		return nil, fmt.Errorf("invalid public read limits: %w", err)
	}
	return &PublicRead{limiter: limiter}, nil
}

// Mount 将公开只读路由（GET/HEAD/OPTIONS）精确挂载到统一的 CORS 与限流中间件后。
// GET/HEAD（含 304）均计入限流额度，OPTIONS 预检不计入额度。
func (p *PublicRead) Mount(router *gin.Engine, path string, handlers ...gin.HandlerFunc) {
	chain := make([]gin.HandlerFunc, 0, len(handlers)+1)
	chain = append(chain, p.admit)
	chain = append(chain, handlers...)
	mountExact(router, http.MethodGet, path, chain...)
	mountExact(router, http.MethodHead, path, chain...)
	mountExact(router, http.MethodOptions, path, p.options)
}

// MountCompressed 在 Mount 基础上额外启用可选 gzip 压缩，供排行榜及后续 Insights 路由复用。
func (p *PublicRead) MountCompressed(router *gin.Engine, path string, handlers ...gin.HandlerFunc) {
	chain := make([]gin.HandlerFunc, 0, len(handlers)+1)
	chain = append(chain, gzipResponse())
	chain = append(chain, handlers...)
	p.Mount(router, path, chain...)
}

func (p *PublicRead) options(c *gin.Context) {
	setPublicReadCORS(c)
	c.Status(http.StatusNoContent)
}

func (p *PublicRead) admit(c *gin.Context) {
	// 先写入公开只读 CORS 响应头再判限流，确保浏览器能读取 429 正文与 Retry-After。
	setPublicReadCORS(c)
	if c.Request.Method == http.MethodOptions {
		c.Next()
		return
	}
	source, err := network.RegistrationSource(c, true)
	if err != nil {
		writeError(c, http.StatusBadRequest, "invalid_source", "Invalid client source")
		return
	}
	if err := p.limiter.Admit(source); err != nil {
		var limited *registration.LimitError
		if !errors.As(err, &limited) {
			writeError(c, http.StatusInternalServerError, "internal_error", "Internal server error")
			return
		}
		c.Header("Retry-After", strconv.FormatInt(limited.RetryAfterSeconds(), 10))
		writeError(c, http.StatusTooManyRequests, "public_read_rate_limited", "Public read requests temporarily limited")
		return
	}
	c.Next()
}
