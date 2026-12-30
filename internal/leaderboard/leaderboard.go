// Package leaderboard 从有界、已结束读事务的公开候选构建全量不可变周期榜单快照。
package leaderboard

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"math"
	"math/big"
	"math/bits"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"cpa-usage-ranking/internal/cache"
	"cpa-usage-ranking/internal/models"
	"cpa-usage-ranking/internal/periods"
	"cpa-usage-ranking/internal/profiles"
	"cpa-usage-ranking/internal/reports"
	"cpa-usage-ranking/internal/statistics"
)

const (
	Overall = "overall"
	Usage   = "usage"
	Cost    = "cost"
	Cache   = "cache"
	Success = "success"
	TTFT    = "ttft"

	// DefaultPageLimit 与 MaxPageLimit 约束公开分页接口的单页规模，避免单次大响应拖垮网络或客户端；
	// 后端周期快照本身保留全部合资格席位的完整排名，不再硬截断 100 名。
	DefaultPageLimit = 100
	MaxPageLimit     = 500
	MaxSearchRunes   = 100

	parallelSortThreshold = 256
)

var (
	allBoardKinds    = [6]string{Overall, Usage, Cost, Cache, Success, TTFT}
	publicBoardKinds = [5]string{Usage, Cost, Cache, Success, TTFT}
)

// ValidBoard 报告给定名称是否为受支持的榜单类型。
func ValidBoard(board string) bool {
	switch board {
	case Overall, Usage, Cost, Cache, Success, TTFT:
		return true
	default:
		return false
	}
}

// ValidPeriod 报告给定名称是否为受支持的周期标识。
func ValidPeriod(period string) bool {
	switch period {
	case "today", "yesterday", "week", "month", "year", "all":
		return true
	default:
		return false
	}
}

// Entry 是唯一公开条目白名单。指标和 ID 使用十进制字符串，避免 JavaScript 丢失 int64 精度。
type Entry struct {
	Rank             int             `json:"rank"`
	ClientID         string          `json:"client_id"`
	DisplayName      string          `json:"display_name"`
	AvatarID         string          `json:"avatar_id"`
	AvatarURL        *string         `json:"avatar_url"`
	ReportingClients []string        `json:"reporting_clients"`
	Metric           string          `json:"metric"`
	Details          *OverallDetails `json:"details,omitempty"`
}

type candidate struct {
	seatIdx    uint32
	id         int64
	profile    statistics.Profile
	metrics    reports.Metrics
	derived    statistics.Derived
	wilson     float64
	score      int64 // 官方百分之一分
	cost       costAmount
	cacheVal   float64
	successVal float64
	ttftVal    float64
}

// Items 是全部六个固定周期；每次读一次原始候选（含按模型明细），构建该周期的六榜不可变内存快照。
func Items() []cache.Item {
	return ItemsWithModels(nil)
}

// ItemsWithModels 返回绑定实时模型目录评分元数据的六个固定周期构建项。
func ItemsWithModels(registry func() *models.Registry) []cache.Item {
	makeItem := func(id, kind string, dayOffset int, completePeriod bool) cache.Item {
		return cache.Item{
			ID:             id,
			Kind:           kind,
			DayOffset:      dayOffset,
			CompletePeriod: completePeriod,
			Public:         true,
			IncludeModels:  true,
			Build: func(ctx context.Context, s statistics.Snapshot, generatedAt time.Time) (any, int, error) {
				var reg *models.Registry
				if registry != nil {
					reg = registry()
				}
				pd, err := BuildPeriodWithModels(ctx, id, s, reg, generatedAt)
				if err != nil {
					return nil, 0, err
				}
				return pd, pd.ApproxBytes, nil
			},
		}
	}
	return []cache.Item{
		makeItem("today", periods.Day, 0, false),
		makeItem("yesterday", periods.Day, -1, false),
		makeItem("week", periods.Week, 0, true),
		makeItem("month", periods.Month, 0, true),
		makeItem("year", periods.Year, 0, false),
		makeItem("all", periods.All, 0, false),
	}
}

// Build 使用中性默认模型元数据构建全量六榜；供未挂载模型目录的调用方与测试使用。
func Build(ctx context.Context, s statistics.Snapshot) (map[string][]Entry, error) {
	return BuildWithModels(ctx, s, nil)
}

// BuildWithModels 使用全部基础候选计算分层标准化参考基准与综合分，并返回完整六榜（不截断 100 名）。
func BuildWithModels(ctx context.Context, s statistics.Snapshot, registry *models.Registry) (map[string][]Entry, error) {
	pd, err := BuildPeriodWithModels(ctx, "", s, registry, time.Time{})
	if err != nil {
		return nil, err
	}
	boards := make(map[string][]Entry, len(allBoardKinds))
	for _, kind := range allBoardKinds {
		b := pd.Boards[kind]
		entries := make([]Entry, len(b.Items))
		for i := range b.Items {
			entries[i] = pd.entryFor(kind, b.Items[i])
		}
		boards[kind] = entries
	}
	return boards, nil
}

// BuildPeriod 使用中性默认模型元数据构建单周期结构化不可变快照。
func BuildPeriod(ctx context.Context, period string, s statistics.Snapshot, generatedAt time.Time) (*PeriodData, error) {
	return BuildPeriodWithModels(ctx, period, s, nil, generatedAt)
}

// BuildPeriodWithModels 构建单周期全量不可变快照：共享席位资料、紧凑有序排名数组、O(1) 席位倒排索引与全榜统计摘要。
func BuildPeriodWithModels(ctx context.Context, period string, s statistics.Snapshot, registry *models.Registry, generatedAt time.Time) (*PeriodData, error) {
	all := make([]*candidate, 0, len(s.Rows))
	for id, m := range s.Rows {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		p, ok := s.Profiles[id]
		if !ok {
			return nil, errors.New("missing public profile")
		}
		d, err := statistics.Derive(m)
		if err != nil && !errors.Is(err, statistics.ErrOverflow) {
			return nil, err
		}
		if m.RequestCount == 0 || (m.SuccessCount == 0 && m.TotalTokens == 0) {
			continue
		}
		w := wilson(m.SuccessCount, m.RequestCount)
		c := &candidate{
			id:         id,
			profile:    p,
			metrics:    m,
			derived:    d,
			wilson:     w,
			successVal: round2(w * 100),
		}
		if d.CacheReadRate.Valid {
			c.cacheVal = float64(roundRatio(m.CacheReadTokens, m.InputTokens, 10000)) / 100
		}
		if d.TTFTMeanMS.Valid && d.TTFTMeanMS.Value > 0 {
			c.ttftVal = round2(d.TTFTMeanMS.Value)
		}
		all = append(all, c)
	}

	// 按 id 升序稳定排序一次：既保证 FCIS 浮点累加确定性，也使模型基线池按 seatID 天然有序。
	slices.SortFunc(all, func(a, b *candidate) int { return cmp.Compare(a.id, b.id) })

	if err := scoreOverallAndCost(ctx, all, s, registry); err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	seats := make([]SeatProfile, len(all))
	seatByID := make(map[int64]uint32, len(all))
	overallRaw := make([]overallRawDetail, len(all))
	approxBytes := 256 + len(all)*(160+24+64)
	for i, c := range all {
		idx := uint32(i)
		c.seatIdx = idx
		rc := c.profile.ReportingClients
		if rc == nil {
			rc = []string{}
		}
		avatarURL := profiles.OptionalGitHubAvatarURL(c.profile.AvatarURL)
		lowerName := strings.ToLower(c.profile.DisplayName)
		clientID := strconv.FormatInt(c.id, 10)
		avatarID := strconv.FormatInt(c.profile.AvatarID, 10)
		seats[i] = SeatProfile{
			ID:               c.id,
			ClientID:         clientID,
			DisplayName:      c.profile.DisplayName,
			LowerName:        lowerName,
			AvatarID:         avatarID,
			AvatarURL:        avatarURL,
			ReportingClients: rc,
		}
		seatByID[c.id] = idx
		overallRaw[i] = makeOverallRawDetail(c)

		approxBytes += len(clientID) + len(c.profile.DisplayName) + len(lowerName) + len(avatarID)
		if avatarURL != nil {
			approxBytes += len(*avatarURL) + 16
		}
		for _, client := range rc {
			approxBytes += len(client) + 16
		}
	}

	genStr := ""
	if !generatedAt.IsZero() {
		genStr = generatedAt.UTC().Format(time.RFC3339Nano)
	}
	pd := &PeriodData{
		Period:      period,
		Kind:        s.Kind,
		Start:       s.Start,
		End:         s.End,
		GeneratedAt: genStr,
		Seats:       seats,
		SeatByID:    seatByID,
		overallRaw:  overallRaw,
		Boards:      make(map[string]*BoardData, len(allBoardKinds)),
	}

	var boardResults [len(allBoardKinds)]*BoardData
	var boardErrs [len(allBoardKinds)]error
	if len(all) >= parallelSortThreshold {
		var wg sync.WaitGroup
		wg.Add(len(allBoardKinds))
		for idx, kind := range allBoardKinds {
			go func(slot int, boardKind string) {
				defer wg.Done()
				boardResults[slot], boardErrs[slot] = buildBoardData(ctx, pd, boardKind, all)
			}(idx, kind)
		}
		wg.Wait()
	} else {
		for idx, kind := range allBoardKinds {
			boardResults[idx], boardErrs[idx] = buildBoardData(ctx, pd, kind, all)
		}
	}

	for idx, kind := range allBoardKinds {
		if boardErrs[idx] != nil {
			return nil, boardErrs[idx]
		}
		b := boardResults[idx]
		pd.Boards[kind] = b
		approxBytes += b.approxBytes
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	pd.ApproxBytes = approxBytes
	pd.tag = computePeriodTag(pd)
	for _, kind := range allBoardKinds {
		if b := pd.Boards[kind]; b != nil {
			b.hotETag = pd.computePageETag(kind, DefaultPageQuery())
		}
	}
	return pd, nil
}

func buildBoardData(ctx context.Context, pd *PeriodData, kind string, all []*candidate) (*BoardData, error) {
	rows := make([]*candidate, 0, len(all))
	for i, c := range all {
		if i&1023 == 0 {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
		}
		switch kind {
		case Usage:
			if c.metrics.TotalTokens == 0 {
				continue
			}
		case Cost:
			if !c.cost.valid {
				continue
			}
		case Cache:
			if !c.derived.CacheReadRate.Valid {
				continue
			}
		case Success:
			if c.metrics.SuccessCount == 0 {
				continue
			}
		case TTFT:
			if !c.derived.TTFTMeanMS.Valid || c.derived.TTFTMeanMS.Value <= 0 {
				continue
			}
		}
		rows = append(rows, c)
	}

	compare := func(a, b *candidate) int {
		switch kind {
		case Overall:
			return cmpInt(b.score, a.score)
		case Usage:
			return cmpInt(b.metrics.TotalTokens, a.metrics.TotalTokens)
		case Cost:
			return cmpCost(b.cost, a.cost)
		case Cache:
			return cmpFloat(b.cacheVal, a.cacheVal)
		case Success:
			return cmpFloat(b.successVal, a.successVal)
		case TTFT:
			return cmpFloat(a.ttftVal, b.ttftVal)
		default:
			return 0
		}
	}

	slices.SortFunc(rows, func(a, b *candidate) int {
		if order := compare(a, b); order != 0 {
			return order
		}
		return cmpInt(a.id, b.id)
	})
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	n := len(rows)
	items := make([]RankedItem, n)
	indexBySeat := make(map[uint32]int, n)
	approxBytes := 128 + n*(32+24)
	rank := 0
	for i, c := range rows {
		if i&1023 == 0 {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
		}
		if i == 0 || compare(rows[i-1], c) != 0 {
			rank = i + 1
		}
		var metric string
		switch kind {
		case Overall:
			metric = fmt.Sprintf("%d.%02d", c.score/100, c.score%100)
		case Usage:
			metric = strconv.FormatInt(c.metrics.TotalTokens, 10)
		case Cost:
			metric = c.cost.format()
		case Cache:
			metric = strconv.FormatFloat(c.cacheVal, 'f', 2, 64)
		case Success:
			metric = strconv.FormatFloat(c.successVal, 'f', 2, 64)
		case TTFT:
			metric = strconv.FormatFloat(c.ttftVal, 'f', 2, 64)
		}
		items[i] = RankedItem{
			SeatIdx: c.seatIdx,
			Rank:    int32(rank),
			Metric:  metric,
		}
		indexBySeat[c.seatIdx] = i
		approxBytes += len(metric)
	}

	topCount := min(3, n)
	topEntries := make([]Entry, topCount)
	for i := 0; i < topCount; i++ {
		topEntries[i] = pd.entryFor(kind, items[i])
	}
	// 为默认热页（最多 DefaultPageLimit 条）惰性生成的 JSON 与 gzip 缓冲预留保守内存预算，防止绕过缓存上限。
	approxBytes += 512 + min(n, DefaultPageLimit)*512

	var summary *BoardSummary
	if n > 0 {
		leaderItem := items[0]
		tailItem := items[n-1]
		minMetric := tailItem.Metric
		maxMetric := leaderItem.Metric
		if kind == TTFT {
			minMetric = leaderItem.Metric
			maxMetric = tailItem.Metric
		}
		summary = &BoardSummary{
			Total:          n,
			LeaderClientID: pd.Seats[leaderItem.SeatIdx].ClientID,
			LeaderMetric:   leaderItem.Metric,
			MinMetric:      minMetric,
			MaxMetric:      maxMetric,
			MedianMetric:   computeMedianMetric(kind, rows, items),
		}
		approxBytes += 128 + len(summary.LeaderClientID) + len(summary.LeaderMetric) + len(summary.MinMetric) + len(summary.MaxMetric) + len(summary.MedianMetric)
	}

	return &BoardData{
		Kind:        kind,
		Items:       items,
		IndexBySeat: indexBySeat,
		Summary:     summary,
		TopEntries:  topEntries,
		approxBytes: approxBytes,
	}, nil
}

func computeMedianMetric(kind string, rows []*candidate, items []RankedItem) string {
	n := len(rows)
	if n == 0 {
		return ""
	}
	if n%2 == 1 {
		return items[n/2].Metric
	}
	lo := rows[n/2-1]
	hi := rows[n/2]
	switch kind {
	case Usage:
		a, b := uint64(lo.metrics.TotalTokens), uint64(hi.metrics.TotalTokens)
		if a > b {
			a, b = b, a
		}
		// 精确半入中位数（零 uint64 溢出），与前端 BigInt (low + high + 1n) / 2n 一致。
		diff := b - a
		mid := a + diff/2 + (diff & 1)
		return strconv.FormatUint(mid, 10)
	case Cost:
		return midpointCost(lo.cost, hi.cost)
	case Overall:
		a, b := lo.score, hi.score
		if a > b {
			a, b = b, a
		}
		diff := b - a
		mid := a + diff/2 + (diff & 1)
		return fmt.Sprintf("%d.%02d", mid/100, mid%100)
	case Cache, Success, TTFT:
		return midpointDecimal2(items[n/2-1].Metric, items[n/2].Metric)
	default:
		return items[n/2].Metric
	}
}

// midpointDecimal2 对两个两位小数非负十进制字符串在百分位整数域内计算精确半入（half-up）中点，
// 避免二进制浮点表示误差（如 1.00 与 1.01 的中点误舍为 1.00）及超大浮点相加溢出为 +Inf。
func midpointDecimal2(aStr, bStr string) string {
	if a, okA := parseUint64Hundredths(aStr); okA {
		if b, okB := parseUint64Hundredths(bStr); okB {
			if a > b {
				a, b = b, a
			}
			diff := b - a
			mid := a + diff/2 + (diff & 1)
			return fmt.Sprintf("%d.%02d", mid/100, mid%100)
		}
	}
	ab, okA := parseBigHundredths(aStr)
	bb, okB := parseBigHundredths(bStr)
	if !okA || !okB {
		return bStr
	}
	sum := ab.Add(ab, bb)
	sum.Add(sum, big.NewInt(1))
	sum.Rsh(sum, 1)
	if sum.IsUint64() {
		mid := sum.Uint64()
		return fmt.Sprintf("%d.%02d", mid/100, mid%100)
	}
	q, r := new(big.Int).QuoRem(sum, big.NewInt(100), new(big.Int))
	return fmt.Sprintf("%s.%02d", q.String(), r.Uint64())
}

func parseUint64Hundredths(s string) (uint64, bool) {
	if len(s) < 4 || s[len(s)-3] != '.' || len(s) > 19 {
		return 0, false
	}
	whole, err := strconv.ParseUint(s[:len(s)-3], 10, 64)
	if err != nil {
		return 0, false
	}
	d1, d2 := s[len(s)-2], s[len(s)-1]
	if d1 < '0' || d1 > '9' || d2 < '0' || d2 > '9' {
		return 0, false
	}
	if whole > (math.MaxUint64-99)/100 {
		return 0, false
	}
	return whole*100 + uint64(d1-'0')*10 + uint64(d2-'0'), true
}

func parseBigHundredths(s string) (*big.Int, bool) {
	if len(s) < 4 || s[len(s)-3] != '.' {
		return nil, false
	}
	d1, d2 := s[len(s)-2], s[len(s)-1]
	if d1 < '0' || d1 > '9' || d2 < '0' || d2 > '9' {
		return nil, false
	}
	digits := s[:len(s)-3] + s[len(s)-2:]
	for i := 0; i < len(digits); i++ {
		if digits[i] < '0' || digits[i] > '9' {
			return nil, false
		}
	}
	v, ok := new(big.Int).SetString(digits, 10)
	return v, ok
}

func wilson(success, requests int64) float64 {
	if requests <= 0 {
		return 0
	}
	success = min(max(int64(0), success), requests)
	const z = 1.959963984540054
	n := float64(requests)
	p := float64(success) / n
	z2 := z * z
	lower := (p + z2/(2*n) - z*math.Sqrt(p*(1-p)/n+z2/(4*n*n))) / (1 + z2/n)
	return math.Max(0, math.Min(1, lower))
}

// 原始计数是 int64；内部先对越界比例做安全钳制，再用 128 位中间值保留精确半分并杜绝 bits.Div64 商超界 panic。
func roundRatio(numerator, denominator int64, multiplier uint64) uint64 {
	if denominator <= 0 || numerator <= 0 {
		return 0
	}
	if numerator >= denominator {
		return multiplier
	}
	d := uint64(denominator)
	hi, lo := bits.Mul64(uint64(numerator), multiplier)
	lo, carry := bits.Add64(lo, d/2, 0)
	hi += carry
	result, _ := bits.Div64(hi, lo, d)
	return result
}

// 排序与展示均使用同一个两位小数值；极大的有限 TTFT 避免乘法溢出。
func round2(v float64) float64 {
	if v > math.MaxFloat64/100 {
		return v
	}
	return math.Round(v*100) / 100
}
func cmpInt(a, b int64) int {
	if a < b {
		return -1
	}
	if a > b {
		return 1
	}
	return 0
}
func cmpFloat(a, b float64) int {
	if a < b {
		return -1
	}
	if a > b {
		return 1
	}
	return 0
}
