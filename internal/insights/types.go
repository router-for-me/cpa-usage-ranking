// Package insights 构建并查询基于 UTC 日汇总与未汇总明细的内存洞察快照。
package insights

import (
	"errors"
	"fmt"
	"strconv"
	"strings"
)

const (
	CostBasisCurrentCatalog = "current_catalog"
	SnapshotWindowDays      = 731
	OverviewDaysCount       = 366
	MaxBuckets              = 400
	MaxCells                = 50000
	DefaultTop              = 10
	MaxTop                  = 50

	Range30d = "30d"
	Range90d = "90d"
	Range1y  = "1y"

	GranularityDay   = "day"
	GranularityWeek  = "week"
	GranularityMonth = "month"

	RankByTokens   = "tokens"
	RankByRequests = "requests"
	RankByCost     = "cost"

	dayLayout = "2006-01-02"
)

var (
	// ErrUnavailable 表示首份 Insights 内存快照尚未构建完成。
	ErrUnavailable = errors.New("insights snapshot unavailable")
	// ErrInvalidParameter 表示请求参数取值或组合非法。
	ErrInvalidParameter = errors.New("invalid insights parameter")
	// ErrCellLimitExceeded 表示单次请求的（桶数 × 实际返回序列数）超出上限。
	ErrCellLimitExceeded = fmt.Errorf("%w: requested result exceeds %d cells; use a coarser granularity or smaller top", ErrInvalidParameter, MaxCells)
	// ErrModelNotFound 表示查询的模型在历史字典与当前目录中均不存在。
	ErrModelNotFound = errors.New("insights model not found")
	// ErrRunning 表示后台刷新 worker 已在运行。
	ErrRunning = errors.New("insights worker already running")
)

// TopSpec 表示 top 参数的规范化结果：All=true 表示全部活跃模型，否则取前 N（1–50）。
type TopSpec struct {
	All bool
	N   int
}

func (t TopSpec) String() string {
	if t.All {
		return "all"
	}
	return strconv.Itoa(t.N)
}

// ModelsQuery 表示 GET /v1/insights/models 经校验与默认值补齐后的查询参数。
type ModelsQuery struct {
	Range       string
	Granularity string
	Top         TopSpec
	RankBy      string
}

// ModelDetailQuery 表示 GET /v1/insights/models/{model} 经校验与默认值补齐后的查询参数。
type ModelDetailQuery struct {
	Range       string
	Granularity string
}

// ParseModelsQuery 校验并规范化 /v1/insights/models 的查询参数；未知参数忽略。
func ParseModelsQuery(values map[string][]string) (ModelsQuery, error) {
	rng, err := parseRangeParam(values)
	if err != nil {
		return ModelsQuery{}, err
	}
	gran, err := parseGranularityParam(values, rng)
	if err != nil {
		return ModelsQuery{}, err
	}
	top, err := parseTopParam(values)
	if err != nil {
		return ModelsQuery{}, err
	}
	rankBy, err := parseRankByParam(values)
	if err != nil {
		return ModelsQuery{}, err
	}
	return ModelsQuery{
		Range:       rng,
		Granularity: gran,
		Top:         top,
		RankBy:      rankBy,
	}, nil
}

// ParseModelDetailQuery 校验并规范化 /v1/insights/models/{model} 的查询参数；未知参数忽略。
func ParseModelDetailQuery(values map[string][]string) (ModelDetailQuery, error) {
	rng, err := parseRangeParam(values)
	if err != nil {
		return ModelDetailQuery{}, err
	}
	gran, err := parseGranularityParam(values, rng)
	if err != nil {
		return ModelDetailQuery{}, err
	}
	return ModelDetailQuery{
		Range:       rng,
		Granularity: gran,
	}, nil
}

func singleQueryValue(values map[string][]string, key string) (string, bool, error) {
	raw, exists := values[key]
	if !exists {
		return "", false, nil
	}
	if len(raw) != 1 || raw[0] == "" {
		return "", true, fmt.Errorf("%w: invalid %s", ErrInvalidParameter, key)
	}
	return raw[0], true, nil
}

func parseRangeParam(values map[string][]string) (string, error) {
	v, present, err := singleQueryValue(values, "range")
	if err != nil {
		return "", err
	}
	if !present {
		return Range30d, nil
	}
	switch v {
	case Range30d, Range90d, Range1y:
		return v, nil
	default:
		return "", fmt.Errorf("%w: invalid range", ErrInvalidParameter)
	}
}

func parseGranularityParam(values map[string][]string, rng string) (string, error) {
	v, present, err := singleQueryValue(values, "granularity")
	if err != nil {
		return "", err
	}
	if !present {
		if rng == Range1y {
			return GranularityWeek, nil
		}
		return GranularityDay, nil
	}
	switch v {
	case GranularityDay, GranularityWeek, GranularityMonth:
		return v, nil
	default:
		return "", fmt.Errorf("%w: invalid granularity", ErrInvalidParameter)
	}
}

func parseTopParam(values map[string][]string) (TopSpec, error) {
	v, present, err := singleQueryValue(values, "top")
	if err != nil {
		return TopSpec{}, err
	}
	if !present {
		return TopSpec{N: DefaultTop}, nil
	}
	if v == "all" {
		return TopSpec{All: true}, nil
	}
	n, err := strconv.Atoi(v)
	if err != nil || n < 1 || n > MaxTop || strconv.Itoa(n) != v {
		return TopSpec{}, fmt.Errorf("%w: invalid top", ErrInvalidParameter)
	}
	return TopSpec{N: n}, nil
}

func parseRankByParam(values map[string][]string) (string, error) {
	v, present, err := singleQueryValue(values, "rank_by")
	if err != nil {
		return "", err
	}
	if !present {
		return RankByTokens, nil
	}
	switch v {
	case RankByTokens, RankByRequests, RankByCost:
		return v, nil
	default:
		return "", fmt.Errorf("%w: invalid rank_by", ErrInvalidParameter)
	}
}

// RangeDays 返回时间范围对应的完整 UTC 日天数（不含今天）。
func RangeDays(rng string) (int, error) {
	switch rng {
	case Range30d:
		return 30, nil
	case Range90d:
		return 90, nil
	case Range1y:
		return 365, nil
	default:
		return 0, fmt.Errorf("%w: invalid range", ErrInvalidParameter)
	}
}

func validateModelsQuery(q ModelsQuery) error {
	if _, err := RangeDays(q.Range); err != nil {
		return err
	}
	switch q.Granularity {
	case GranularityDay, GranularityWeek, GranularityMonth:
	default:
		return fmt.Errorf("%w: invalid granularity", ErrInvalidParameter)
	}
	if !q.Top.All && (q.Top.N < 1 || q.Top.N > MaxTop) {
		return fmt.Errorf("%w: invalid top", ErrInvalidParameter)
	}
	switch q.RankBy {
	case RankByTokens, RankByRequests, RankByCost:
	default:
		return fmt.Errorf("%w: invalid rank_by", ErrInvalidParameter)
	}
	return nil
}

func validateModelDetailQuery(q ModelDetailQuery) error {
	if _, err := RangeDays(q.Range); err != nil {
		return err
	}
	switch q.Granularity {
	case GranularityDay, GranularityWeek, GranularityMonth:
		return nil
	default:
		return fmt.Errorf("%w: invalid granularity", ErrInvalidParameter)
	}
}

// OverviewResponse 为 GET /v1/insights/overview 的列式公开响应。
type OverviewResponse struct {
	GeneratedAt string       `json:"generated_at"`
	Today       string       `json:"today"`
	DataSince   string       `json:"data_since"`
	CostBasis   string       `json:"cost_basis"`
	Starts      []string     `json:"starts"`
	Partial     []bool       `json:"partial"`
	Final       []bool       `json:"final"`
	Days        OverviewDays `json:"days"`
}

// OverviewDays 保存最近 366 个 UTC 日的全站合计列式数组（不含任何人数或座位数字段）。
type OverviewDays struct {
	TotalTokens      []*string `json:"total_tokens"`
	InputTokens      []*string `json:"input_tokens"`
	OutputTokens     []*string `json:"output_tokens"`
	CacheReadTokens  []*string `json:"cache_read_tokens"`
	CacheWriteTokens []*string `json:"cache_write_tokens"`
	ReasoningTokens  []*string `json:"reasoning_tokens"`
	RequestCount     []*string `json:"request_count"`
	SuccessCount     []*string `json:"success_count"`
	TTFTSumMS        []*string `json:"ttft_sum_ms"`
	TTFTSamples      []*string `json:"ttft_samples"`
	LatencySumMS     []*string `json:"latency_sum_ms"`
	LatencySamples   []*string `json:"latency_samples"`
	ModelCount       []*string `json:"model_count"`
	Cost             []*string `json:"cost"`
}

// ColumnarMetrics 保存一组按时间桶对齐的 12 个原始指标与预估花费列式数组。
type ColumnarMetrics struct {
	TotalTokens      []*string `json:"total_tokens"`
	InputTokens      []*string `json:"input_tokens"`
	OutputTokens     []*string `json:"output_tokens"`
	CacheReadTokens  []*string `json:"cache_read_tokens"`
	CacheWriteTokens []*string `json:"cache_write_tokens"`
	ReasoningTokens  []*string `json:"reasoning_tokens"`
	RequestCount     []*string `json:"request_count"`
	SuccessCount     []*string `json:"success_count"`
	TTFTSumMS        []*string `json:"ttft_sum_ms"`
	TTFTSamples      []*string `json:"ttft_samples"`
	LatencySumMS     []*string `json:"latency_sum_ms"`
	LatencySamples   []*string `json:"latency_samples"`
	Cost             []*string `json:"cost"`
}

// ModelSeries 表示单个模型在 /v1/insights/models 中的列式时间序列。
type ModelSeries struct {
	Model string `json:"model"`
	ColumnarMetrics
}

// MetricsSummary 保存单个时间窗口（完整日）的 12 个原始指标标量字符串汇总。
type MetricsSummary struct {
	TotalTokens      string `json:"total_tokens"`
	InputTokens      string `json:"input_tokens"`
	OutputTokens     string `json:"output_tokens"`
	CacheReadTokens  string `json:"cache_read_tokens"`
	CacheWriteTokens string `json:"cache_write_tokens"`
	ReasoningTokens  string `json:"reasoning_tokens"`
	RequestCount     string `json:"request_count"`
	SuccessCount     string `json:"success_count"`
	TTFTSumMS        string `json:"ttft_sum_ms"`
	TTFTSamples      string `json:"ttft_samples"`
	LatencySumMS     string `json:"latency_sum_ms"`
	LatencySamples   string `json:"latency_samples"`
}

// ModelSummary 表示单个模型在完整日周期内的本期/上期汇总、首次出现日、花费与缓存节省。
type ModelSummary struct {
	Model        string          `json:"model"`
	Current      MetricsSummary  `json:"current"`
	Previous     *MetricsSummary `json:"previous"`
	FirstSeen    *string         `json:"first_seen"`
	Cost         *string         `json:"cost"`
	CacheSavings *string         `json:"cache_savings"`
}

// ModelsResponse 为 GET /v1/insights/models 的列式公开响应。
type ModelsResponse struct {
	GeneratedAt string           `json:"generated_at"`
	Today       string           `json:"today"`
	DataSince   string           `json:"data_since"`
	CostBasis   string           `json:"cost_basis"`
	Range       string           `json:"range"`
	Granularity string           `json:"granularity"`
	Top         string           `json:"top"`
	RankBy      string           `json:"rank_by"`
	Starts      []string         `json:"starts"`
	Partial     []bool           `json:"partial"`
	Final       []bool           `json:"final"`
	Total       ColumnarMetrics  `json:"total"`
	Series      []ModelSeries    `json:"series"`
	Other       *ColumnarMetrics `json:"other"`
	Models      []ModelSummary   `json:"models"`
}

// ModelDetailResponse 为 GET /v1/insights/models/{model} 的列式公开响应。
type ModelDetailResponse struct {
	GeneratedAt  string          `json:"generated_at"`
	Today        string          `json:"today"`
	DataSince    string          `json:"data_since"`
	CostBasis    string          `json:"cost_basis"`
	Model        string          `json:"model"`
	Range        string          `json:"range"`
	Granularity  string          `json:"granularity"`
	Starts       []string        `json:"starts"`
	Partial      []bool          `json:"partial"`
	Final        []bool          `json:"final"`
	Buckets      ColumnarMetrics `json:"buckets"`
	Current      MetricsSummary  `json:"current"`
	Previous     *MetricsSummary `json:"previous"`
	FirstSeen    *string         `json:"first_seen"`
	Cost         *string         `json:"cost"`
	CacheSavings *string         `json:"cache_savings"`
}

func asciiLower(s string) string {
	for i := 0; i < len(s); i++ {
		if s[i] >= 'A' && s[i] <= 'Z' {
			return strings.ToLower(s)
		}
	}
	return s
}
