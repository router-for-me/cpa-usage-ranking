package reports

import "math"

const (
	maxDailyTokens   = 10_000_000_000_000
	maxDailyRequests = 100_000_000
	maxAverageMS     = 3_600_000
	minTTFTAverageMS = 1
)

// Metrics is the shared storage and aggregation representation. Averages are
// converted to sums with their actual sample counts, never guessed from requests.
type Metrics struct {
	TotalTokens      int64
	InputTokens      int64
	OutputTokens     int64
	CacheReadTokens  int64
	CacheWriteTokens int64
	ReasoningTokens  int64
	RequestCount     int64
	SuccessCount     int64
	TTFTSumMS        float64
	TTFTSamples      int64
	LatencySumMS     float64
	LatencySamples   int64
}

// Validate checks report metadata and hard bounds on item metrics.
func Validate(report Report) error {
	if report.Revision < 0 || !validReportingClient(report.ReportingClient) {
		return ErrInvalid
	}
	var tokens, requests int64
	for _, item := range report.Items {
		m, err := itemMetrics(item)
		if err != nil || m.TotalTokens > maxDailyTokens-tokens || m.RequestCount > maxDailyRequests-requests {
			return ErrInvalid
		}
		// Count all declared items, including duplicate and unknown models.
		tokens += m.TotalTokens
		requests += m.RequestCount
	}
	return nil
}

// 面板标识是可公开的产品代号；空串表示未提供。
func validReportingClient(slug string) bool {
	if len(slug) > 64 {
		return false
	}
	for i, c := range slug {
		if !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || i > 0 && c == '-') {
			return false
		}
	}
	return true
}

func itemMetrics(item Item) (Metrics, error) {
	m := Metrics{
		TotalTokens: item.TotalTokens, InputTokens: item.InputTokens, OutputTokens: item.OutputTokens,
		CacheReadTokens: item.CacheReadTokens, CacheWriteTokens: item.CacheWriteTokens, ReasoningTokens: item.ReasoningTokens,
		RequestCount: item.RequestCount, SuccessCount: item.SuccessCount,
		TTFTSamples: item.TTFTSamples, LatencySamples: item.LatencySamples,
	}
	for _, n := range []int64{m.TotalTokens, m.InputTokens, m.OutputTokens, m.CacheReadTokens, m.CacheWriteTokens, m.ReasoningTokens} {
		if n < 0 || n > maxDailyTokens {
			return Metrics{}, ErrInvalid
		}
	}
	for _, n := range []int64{m.RequestCount, m.SuccessCount, m.TTFTSamples, m.LatencySamples} {
		if n < 0 || n > maxDailyRequests {
			return Metrics{}, ErrInvalid
		}
	}
	if m.CacheReadTokens+m.CacheWriteTokens > m.InputTokens || m.ReasoningTokens > m.OutputTokens ||
		m.SuccessCount > m.RequestCount || m.TTFTSamples > m.RequestCount || m.LatencySamples > m.RequestCount {
		return Metrics{}, ErrInvalid
	}
	classified := m.InputTokens + m.OutputTokens
	if m.TotalTokens == 0 {
		m.TotalTokens = classified
	}
	if classified > m.TotalTokens || m.TotalTokens > maxDailyTokens {
		return Metrics{}, ErrInvalid
	}
	// 仅兼容没有成功与耗时样本的纯 Token 用量上报。
	if m.RequestCount == 0 && m.TotalTokens > 0 {
		m.RequestCount = 1
	}
	if m.TTFTSamples > 0 && (item.TTFTAvgMS == nil || *item.TTFTAvgMS < minTTFTAverageMS) {
		return Metrics{}, ErrInvalid
	}
	var err error
	if m.TTFTSumMS, m.TTFTSamples, err = normalizeDuration(item.TTFTAvgMS, m.TTFTSamples); err != nil {
		return Metrics{}, err
	}
	if m.LatencySumMS, m.LatencySamples, err = normalizeDuration(item.LatencyAvgMS, m.LatencySamples); err != nil {
		return Metrics{}, err
	}
	return m, nil
}

// 样本数为 0 时忽略合法均值；未提供均值的总耗时观测不计样本。
func normalizeDuration(avg *float64, samples int64) (float64, int64, error) {
	if avg != nil && (math.IsNaN(*avg) || *avg < 0 || *avg > maxAverageMS) {
		return 0, 0, ErrInvalid
	}
	if samples == 0 || avg == nil {
		return 0, 0, nil
	}
	return *avg * float64(samples), samples, nil
}

func addInt(a, b int64) (int64, bool) {
	if a < 0 || b < 0 || a > math.MaxInt64-b {
		return 0, false
	}
	return a + b, true
}
