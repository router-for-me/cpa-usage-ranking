package httpserver

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"cpa-usage-ranking/internal/cache"
	"cpa-usage-ranking/internal/leaderboard"
	"github.com/gin-gonic/gin"
)

const (
	leaderboardSearchMaxConcurrency = 8
	leaderboardSearchQueueTimeout   = 2 * time.Second
	leaderboardSearchRetryAfterSec  = "2"
	maxLeaderboardOffset            = 10_000_000
	maxLeaderboardPage              = 1_000_000
)

type leaderboardCache interface {
	Current() (cache.Snapshot, error)
}

// MountLeaderboards 只读取已发布的缓存轮次，不触发数据库查询或计算。
// 支持默认首页预编码+预压缩零开销直出、ETag/304 条件请求、全量分页与服务端搜索，
// 以及 O(1) 单席位跨榜汇总接口。
func MountLeaderboards(router *gin.Engine, source leaderboardCache, publicRead *PublicRead) error {
	if router == nil || source == nil || publicRead == nil {
		return fmt.Errorf("invalid leaderboard HTTP configuration")
	}
	searchSem := make(chan struct{}, leaderboardSearchMaxConcurrency)

	loadPeriod := func(c *gin.Context, period string) (*leaderboard.PeriodData, bool) {
		snapshot, err := source.Current()
		if errors.Is(err, cache.ErrUnavailable) {
			writeError(c, http.StatusServiceUnavailable, "leaderboard_unavailable", "Leaderboard cache is not ready")
			return nil, false
		}
		if err != nil {
			writeError(c, http.StatusInternalServerError, "internal_error", "Internal server error")
			return nil, false
		}
		entry, ok := snapshot.Get(period)
		if !ok {
			writeError(c, http.StatusServiceUnavailable, "leaderboard_unavailable", "Leaderboard cache is not ready for this period")
			return nil, false
		}
		pd, ok := entry.Value.(*leaderboard.PeriodData)
		if !ok || pd == nil {
			writeError(c, http.StatusInternalServerError, "internal_error", "Internal server error")
			return nil, false
		}
		return pd, true
	}

	acquireSearchSlot := func(c *gin.Context) bool {
		select {
		case searchSem <- struct{}{}:
			return true
		default:
		}
		timer := time.NewTimer(leaderboardSearchQueueTimeout)
		defer timer.Stop()
		select {
		case searchSem <- struct{}{}:
			return true
		case <-c.Request.Context().Done():
			return false
		case <-timer.C:
			c.Header("Retry-After", leaderboardSearchRetryAfterSec)
			writeError(c, http.StatusServiceUnavailable, "leaderboard_busy", "Leaderboard search is temporarily busy; retry later")
			return false
		}
	}

	writeNotModified := func(c *gin.Context, etag string) {
		c.Header("Cache-Control", "no-cache")
		c.Header("ETag", etag)
		c.Status(http.StatusNotModified)
	}

	serveBoard := func(c *gin.Context) {
		board, period := c.Param("board"), c.Param("period")
		if !leaderboard.ValidBoard(board) || !leaderboard.ValidPeriod(period) {
			writeError(c, http.StatusBadRequest, "invalid_parameter", "Invalid leaderboard or period")
			return
		}
		query, err := parseLeaderboardPageQuery(c.Request.URL.RawQuery)
		if err != nil {
			writeError(c, http.StatusBadRequest, "invalid_parameter", "Invalid leaderboard query parameter")
			return
		}
		pd, ok := loadPeriod(c, period)
		if !ok {
			return
		}
		etag, ok := pd.PageETag(board, query)
		if !ok {
			writeError(c, http.StatusInternalServerError, "internal_error", "Internal server error")
			return
		}
		if matched, wildcard := parseIfNoneMatch(c.Request.Header, etag); matched || wildcard {
			writeNotModified(c, etag)
			return
		}
		if c.Request.Method == http.MethodHead {
			c.Header("Cache-Control", "no-cache")
			c.Header("ETag", etag)
			c.Header("Content-Type", "application/json; charset=utf-8")
			c.Status(http.StatusOK)
			return
		}
		if query.IsDefault() {
			plain, gz, _, ok, err := pd.DefaultPageEncoded(board)
			if !ok || err != nil {
				writeError(c, http.StatusInternalServerError, "internal_error", "Internal server error")
				return
			}
			c.Header("Cache-Control", "no-cache")
			c.Header("ETag", etag)
			// 热页在缓存内已预压缩：声明 Content-Encoding: gzip 后 gzipResponse 自动直通透传，零重复压缩。
			if acceptsGzip(c.Request.Header) && len(gz) > 0 {
				c.Header("Content-Encoding", "gzip")
				c.Data(http.StatusOK, "application/json; charset=utf-8", gz)
				return
			}
			c.Data(http.StatusOK, "application/json; charset=utf-8", plain)
			return
		}

		if query.Query != "" {
			if !acquireSearchSlot(c) {
				return
			}
			defer func() { <-searchSem }()
		}
		resp, ok, err := pd.QueryPage(c.Request.Context(), board, query)
		if err != nil {
			if c.Request.Context().Err() != nil {
				return
			}
			writeError(c, http.StatusInternalServerError, "internal_error", "Internal server error")
			return
		}
		if !ok {
			writeError(c, http.StatusInternalServerError, "internal_error", "Internal server error")
			return
		}
		encoded, err := json.Marshal(resp)
		if err != nil {
			writeError(c, http.StatusInternalServerError, "internal_error", "Internal server error")
			return
		}
		c.Header("Cache-Control", "no-cache")
		c.Header("ETag", etag)
		writeEncodedJSON(c, http.StatusOK, encoded)
	}

	serveParticipant := func(c *gin.Context) {
		board, period := c.Param("board"), c.Param("period")
		if !leaderboard.ValidBoard(board) || !leaderboard.ValidPeriod(period) {
			writeError(c, http.StatusBadRequest, "invalid_parameter", "Invalid leaderboard or period")
			return
		}
		clientID, err := parsePositiveClientID(c.Param("client_id"))
		if err != nil {
			writeError(c, http.StatusBadRequest, "invalid_parameter", "Invalid participant id")
			return
		}
		pd, ok := loadPeriod(c, period)
		if !ok {
			return
		}
		etag, found := pd.ParticipantETag(clientID, board)
		if !found {
			writeError(c, http.StatusNotFound, "participant_not_found", "Participant not found in this period")
			return
		}
		if matched, wildcard := parseIfNoneMatch(c.Request.Header, etag); matched || wildcard {
			writeNotModified(c, etag)
			return
		}
		if c.Request.Method == http.MethodHead {
			c.Header("Cache-Control", "no-cache")
			c.Header("ETag", etag)
			c.Header("Content-Type", "application/json; charset=utf-8")
			c.Status(http.StatusOK)
			return
		}
		summary, found := pd.ParticipantSummary(clientID, board)
		if !found {
			writeError(c, http.StatusNotFound, "participant_not_found", "Participant not found in this period")
			return
		}
		encoded, err := json.Marshal(summary)
		if err != nil {
			writeError(c, http.StatusInternalServerError, "internal_error", "Internal server error")
			return
		}
		c.Header("Cache-Control", "no-cache")
		c.Header("ETag", etag)
		writeEncodedJSON(c, http.StatusOK, encoded)
	}

	publicRead.MountCompressed(router, "/v1/leaderboards/:board/:period", serveBoard)
	publicRead.MountCompressed(router, "/v1/leaderboards/:board/:period/participants/:client_id", serveParticipant)
	return nil
}

// parseLeaderboardPageQuery 仅严格校验受控参数（limit / offset / page / q），
// 其他未知查询参数（含兼容老调用方的附加参数）继续保持静默忽略。
func parseLeaderboardPageQuery(rawQuery string) (leaderboard.PageQuery, error) {
	q := leaderboard.DefaultPageQuery()
	if rawQuery == "" {
		return q, nil
	}
	var (
		hasLimit  bool
		hasOffset bool
		hasPage   bool
		hasSearch bool
		pageVal   int
	)
	for rawQuery != "" {
		var pair string
		if idx := strings.IndexByte(rawQuery, '&'); idx >= 0 {
			pair = rawQuery[:idx]
			rawQuery = rawQuery[idx+1:]
		} else {
			pair = rawQuery
			rawQuery = ""
		}
		if pair == "" {
			continue
		}
		rawKey, rawVal, _ := strings.Cut(pair, "=")
		key, err := url.QueryUnescape(rawKey)
		if err != nil {
			continue
		}
		switch key {
		case "limit", "offset", "page", "q":
		default:
			continue
		}
		val, err := url.QueryUnescape(rawVal)
		if err != nil {
			return leaderboard.PageQuery{}, fmt.Errorf("invalid %s encoding", key)
		}
		switch key {
		case "limit":
			if hasLimit {
				return leaderboard.PageQuery{}, fmt.Errorf("duplicate limit")
			}
			hasLimit = true
			if val == "" {
				continue
			}
			n, err := strconv.Atoi(val)
			if err != nil || n < 1 || n > leaderboard.MaxPageLimit {
				return leaderboard.PageQuery{}, fmt.Errorf("invalid limit")
			}
			q.Limit = n
		case "offset":
			if hasOffset {
				return leaderboard.PageQuery{}, fmt.Errorf("duplicate offset")
			}
			hasOffset = true
			if val == "" {
				continue
			}
			n, err := strconv.Atoi(val)
			if err != nil || n < 0 || n > maxLeaderboardOffset {
				return leaderboard.PageQuery{}, fmt.Errorf("invalid offset")
			}
			q.Offset = n
		case "page":
			if hasPage {
				return leaderboard.PageQuery{}, fmt.Errorf("duplicate page")
			}
			hasPage = true
			if val == "" {
				continue
			}
			n, err := strconv.Atoi(val)
			if err != nil || n < 1 || n > maxLeaderboardPage {
				return leaderboard.PageQuery{}, fmt.Errorf("invalid page")
			}
			pageVal = n
		case "q":
			if hasSearch {
				return leaderboard.PageQuery{}, fmt.Errorf("duplicate q")
			}
			hasSearch = true
			trimmed := strings.TrimSpace(val)
			if !utf8.ValidString(trimmed) || utf8.RuneCountInString(trimmed) > leaderboard.MaxSearchRunes {
				return leaderboard.PageQuery{}, fmt.Errorf("invalid q")
			}
			q.Query = trimmed
		}
	}
	if hasPage && hasOffset {
		return leaderboard.PageQuery{}, fmt.Errorf("page and offset are mutually exclusive")
	}
	if hasPage && pageVal > 0 {
		offset := int64(pageVal-1) * int64(q.Limit)
		if offset > maxLeaderboardOffset {
			return leaderboard.PageQuery{}, fmt.Errorf("page out of range")
		}
		q.Offset = int(offset)
	}
	return q, nil
}

func parsePositiveClientID(raw string) (int64, error) {
	if raw == "" || raw[0] == '0' {
		return 0, fmt.Errorf("invalid id")
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] < '0' || raw[i] > '9' {
			return 0, fmt.Errorf("invalid id")
		}
	}
	id, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || id <= 0 {
		return 0, fmt.Errorf("invalid id")
	}
	return id, nil
}
