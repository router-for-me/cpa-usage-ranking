package httpserver

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"cpa-usage-ranking/internal/insights"
	"github.com/gin-gonic/gin"
)

const (
	defaultInsightsMaxConcurrentComputes = 2
	defaultInsightsQueueTimeout          = 10 * time.Second
	defaultInsightsRetryAfterSeconds     = 5
)

// InsightsSource 提供只读内存洞察快照，不直接访问 SQLite。
type InsightsSource interface {
	Current() (*insights.Snapshot, error)
}

// InsightsHTTPOptions 配置 Insights 公开接口的重计算并发上限与排队超时。
type InsightsHTTPOptions struct {
	MaxConcurrentComputes int
	QueueTimeout          time.Duration
	RetryAfterSeconds     int
	// OnCompute 在取得计算名额后、释放名额前调用，主要用于测试计算并发占用与排队超时。
	OnCompute func(context.Context)
}

// DefaultInsightsHTTPOptions 返回生产默认的 Insights 计算并发保护参数（并发上限 2、排队上限 10s）。
func DefaultInsightsHTTPOptions() InsightsHTTPOptions {
	return InsightsHTTPOptions{
		MaxConcurrentComputes: defaultInsightsMaxConcurrentComputes,
		QueueTimeout:          defaultInsightsQueueTimeout,
		RetryAfterSeconds:     defaultInsightsRetryAfterSeconds,
	}
}

// MountInsights 使用默认并发保护将三个公开 Insights 路由挂载到统一公开只读压缩中间件上。
func MountInsights(router *gin.Engine, source InsightsSource, publicRead *PublicRead) error {
	return MountInsightsWithOptions(router, source, publicRead, DefaultInsightsHTTPOptions())
}

// MountInsightsWithOptions 挂载 /v1/insights/overview、/v1/insights/models、/v1/insights/models/:model。
func MountInsightsWithOptions(router *gin.Engine, source InsightsSource, publicRead *PublicRead, opts InsightsHTTPOptions) error {
	if router == nil || source == nil || publicRead == nil {
		return fmt.Errorf("invalid insights HTTP configuration")
	}
	if opts.MaxConcurrentComputes <= 0 || opts.QueueTimeout <= 0 || opts.RetryAfterSeconds <= 0 {
		return fmt.Errorf("invalid insights HTTP concurrency options")
	}

	sem := make(chan struct{}, opts.MaxConcurrentComputes)
	retryAfter := strconv.Itoa(opts.RetryAfterSeconds)

	acquireSlot := func(c *gin.Context) bool {
		select {
		case sem <- struct{}{}:
			return true
		default:
		}
		timer := time.NewTimer(opts.QueueTimeout)
		defer timer.Stop()
		select {
		case sem <- struct{}{}:
			return true
		case <-c.Request.Context().Done():
			return false
		case <-timer.C:
			c.Header("Retry-After", retryAfter)
			writeError(c, http.StatusServiceUnavailable, "insights_busy", "Insights computation is busy; retry later")
			return false
		}
	}

	loadSnapshot := func(c *gin.Context) (*insights.Snapshot, bool) {
		snap, err := source.Current()
		if errors.Is(err, insights.ErrUnavailable) {
			writeError(c, http.StatusServiceUnavailable, "insights_unavailable", "Insights snapshot is not ready")
			return nil, false
		}
		if err != nil {
			writeError(c, http.StatusInternalServerError, "internal_error", "Internal server error")
			return nil, false
		}
		return snap, true
	}

	writeNotModified := func(c *gin.Context, etag string) {
		c.Header("Cache-Control", "no-cache")
		c.Header("ETag", etag)
		c.Status(http.StatusNotModified)
	}

	// computeEncoded 在计算名额保护下完成聚合与 JSON 编码，函数返回时立即释放名额，
	// 避免慢客户端下载响应体期间长时间占用计算名额。
	computeEncoded := func(c *gin.Context, build func() (any, error)) ([]byte, error, bool) {
		if !acquireSlot(c) {
			return nil, nil, false
		}
		defer func() { <-sem }()
		if opts.OnCompute != nil {
			opts.OnCompute(c.Request.Context())
		}
		resp, err := build()
		if err != nil {
			return nil, err, true
		}
		if c.Request.Method == http.MethodHead {
			return nil, nil, true
		}
		encoded, err := json.Marshal(resp)
		if err != nil {
			return nil, err, true
		}
		return encoded, nil, true
	}

	serveOverview := func(c *gin.Context) {
		snap, ok := loadSnapshot(c)
		if !ok {
			return
		}
		etag := snap.OverviewETag()
		// 304 条件请求在获取重计算并发名额前直接完成，避免高频轮询抢占计算资源。
		if matched, wildcard := parseIfNoneMatch(c.Request.Header, etag); matched || wildcard {
			writeNotModified(c, etag)
			return
		}
		encoded, err, ok := computeEncoded(c, func() (any, error) {
			return snap.BuildOverview()
		})
		if !ok {
			return
		}
		if err != nil {
			writeError(c, http.StatusInternalServerError, "internal_error", "Internal server error")
			return
		}
		c.Header("Cache-Control", "no-cache")
		c.Header("ETag", etag)
		writeEncodedJSON(c, http.StatusOK, encoded)
	}

	serveModels := func(c *gin.Context) {
		values, err := url.ParseQuery(c.Request.URL.RawQuery)
		if err != nil {
			writeError(c, http.StatusBadRequest, "invalid_parameter", "Invalid insights query parameter")
			return
		}
		query, err := insights.ParseModelsQuery(values)
		if err != nil {
			writeError(c, http.StatusBadRequest, "invalid_parameter", "Invalid insights query parameter")
			return
		}
		snap, ok := loadSnapshot(c)
		if !ok {
			return
		}
		etag := snap.ModelsETag(query)
		if matched, wildcard := parseIfNoneMatch(c.Request.Header, etag); matched {
			writeNotModified(c, etag)
			return
		} else if wildcard {
			// If-None-Match: * 仅对不超单次格数上限的合法请求返回 304。
			if exceeded, checkErr := snap.ModelsExceedsCellLimit(query); checkErr == nil && !exceeded {
				writeNotModified(c, etag)
				return
			}
		}
		encoded, err, ok := computeEncoded(c, func() (any, error) {
			return snap.BuildModels(query)
		})
		if !ok {
			return
		}
		switch {
		case errors.Is(err, insights.ErrCellLimitExceeded):
			writeError(c, http.StatusBadRequest, "invalid_parameter", "Requested result exceeds cell limit; use a coarser granularity or smaller top")
			return
		case errors.Is(err, insights.ErrInvalidParameter):
			writeError(c, http.StatusBadRequest, "invalid_parameter", "Invalid insights query parameter")
			return
		case err != nil:
			writeError(c, http.StatusInternalServerError, "internal_error", "Internal server error")
			return
		}
		c.Header("Cache-Control", "no-cache")
		c.Header("ETag", etag)
		writeEncodedJSON(c, http.StatusOK, encoded)
	}

	serveModelDetail := func(c *gin.Context) {
		values, err := url.ParseQuery(c.Request.URL.RawQuery)
		if err != nil {
			writeError(c, http.StatusBadRequest, "invalid_parameter", "Invalid insights query parameter")
			return
		}
		query, err := insights.ParseModelDetailQuery(values)
		if err != nil {
			writeError(c, http.StatusBadRequest, "invalid_parameter", "Invalid insights query parameter")
			return
		}
		snap, ok := loadSnapshot(c)
		if !ok {
			return
		}
		modelID, modelName, found := snap.ResolveModel(c.Param("model"))
		if !found {
			writeError(c, http.StatusNotFound, "model_not_found", "Model not found")
			return
		}
		etag := snap.ModelDetailETag(modelID, query)
		if matched, wildcard := parseIfNoneMatch(c.Request.Header, etag); matched || wildcard {
			writeNotModified(c, etag)
			return
		}
		encoded, err, ok := computeEncoded(c, func() (any, error) {
			return snap.BuildModelDetail(modelID, modelName, query)
		})
		if !ok {
			return
		}
		switch {
		case errors.Is(err, insights.ErrInvalidParameter):
			writeError(c, http.StatusBadRequest, "invalid_parameter", "Invalid insights query parameter")
			return
		case err != nil:
			writeError(c, http.StatusInternalServerError, "internal_error", "Internal server error")
			return
		}
		c.Header("Cache-Control", "no-cache")
		c.Header("ETag", etag)
		writeEncodedJSON(c, http.StatusOK, encoded)
	}

	publicRead.MountCompressed(router, "/v1/insights/overview", serveOverview)
	publicRead.MountCompressed(router, "/v1/insights/models", serveModels)
	publicRead.MountCompressed(router, "/v1/insights/models/:model", serveModelDetail)
	return nil
}

func writeEncodedJSON(c *gin.Context, status int, encoded []byte) {
	if c.Request.Method == http.MethodHead {
		c.Header("Content-Type", "application/json; charset=utf-8")
		c.Status(status)
		return
	}
	c.Data(status, "application/json; charset=utf-8", encoded)
}

// parseIfNoneMatch 按 RFC 9110 弱比较规则匹配 If-None-Match 与目标 ETag。
func parseIfNoneMatch(header http.Header, etag string) (matched bool, wildcard bool) {
	target, ok := opaqueETag(etag)
	if !ok {
		return false, false
	}
	for _, raw := range header.Values("If-None-Match") {
		s := strings.TrimSpace(raw)
		if s == "*" {
			wildcard = true
			continue
		}
		for s != "" {
			s = strings.TrimLeft(s, " \t,")
			if s == "" {
				break
			}
			if strings.HasPrefix(s, "*") {
				rest := strings.TrimLeft(s[1:], " \t")
				if rest == "" || strings.HasPrefix(rest, ",") {
					wildcard = true
					s = rest
					continue
				}
				return false, false
			}
			if strings.HasPrefix(s, "W/") {
				s = s[2:]
			}
			if !strings.HasPrefix(s, `"`) {
				return false, false
			}
			end := strings.IndexByte(s[1:], '"')
			if end < 0 {
				return false, false
			}
			if s[1:1+end] == target {
				matched = true
			}
			s = s[1+end+1:]
		}
	}
	return matched, wildcard
}

func opaqueETag(etag string) (string, bool) {
	s := strings.TrimSpace(etag)
	s = strings.TrimPrefix(s, "W/")
	if len(s) < 2 || s[0] != '"' || s[len(s)-1] != '"' {
		return "", false
	}
	return s[1 : len(s)-1], true
}
