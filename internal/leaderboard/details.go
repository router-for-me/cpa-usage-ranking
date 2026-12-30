package leaderboard

import (
	"fmt"
	"strconv"

	"cpa-usage-ranking/internal/statistics"
)

// OverallDetails 只公开总榜已确认的六项数据，来自评分使用的同一份周期合计。
// 比例为百分数；没有分母、测量样本或耗时均值非正时为 null，不以零代替未知。
type OverallDetails struct {
	TotalTokens   string  `json:"total_tokens"`
	RequestCount  string  `json:"request_count"`
	SuccessRate   string  `json:"success_rate"`
	CacheReadRate *string `json:"cache_read_rate"`
	TTFTMeanMS    *string `json:"ttft_mean_ms"`
	LatencyMeanMS *string `json:"latency_mean_ms"`
}

// overallRawDetail 以紧凑纯数值保存在内存周期快照中，仅在分页输出当前页 overall 条目时格式化为字符串，
// 避免在全量榜单构建期为数万席位预分配大量短字符串与指针对象。
type overallRawDetail struct {
	totalTokens     int64
	requestCount    int64
	successCount    int64
	inputTokens     int64
	cacheReadTokens int64
	ttftMeanMS      statistics.Optional
	latencyMeanMS   statistics.Optional
}

func makeOverallRawDetail(c *candidate) overallRawDetail {
	m := c.metrics
	return overallRawDetail{
		totalTokens:     m.TotalTokens,
		requestCount:    m.RequestCount,
		successCount:    m.SuccessCount,
		inputTokens:     m.InputTokens,
		cacheReadTokens: m.CacheReadTokens,
		ttftMeanMS:      c.derived.TTFTMeanMS,
		latencyMeanMS:   c.derived.LatencyMeanMS,
	}
}

func (r overallRawDetail) format() *OverallDetails {
	d := &OverallDetails{
		TotalTokens:   strconv.FormatInt(r.totalTokens, 10),
		RequestCount:  strconv.FormatInt(r.requestCount, 10),
		SuccessRate:   percentage(r.successCount, r.requestCount),
		TTFTMeanMS:    measuredMean(r.ttftMeanMS),
		LatencyMeanMS: measuredMean(r.latencyMeanMS),
	}
	if r.inputTokens > 0 {
		value := percentage(r.cacheReadTokens, r.inputTokens)
		d.CacheReadRate = &value
	}
	return d
}

func percentage(numerator, denominator int64) string {
	value := roundRatio(numerator, denominator, 10000)
	return fmt.Sprintf("%d.%02d", value/100, value%100)
}

func measuredMean(value statistics.Optional) *string {
	if !value.Valid || value.Value <= 0 {
		return nil
	}
	text := strconv.FormatFloat(round2(value.Value), 'f', 2, 64)
	return &text
}

func overallDetails(c *candidate) *OverallDetails {
	return makeOverallRawDetail(c).format()
}
