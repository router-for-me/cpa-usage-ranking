package insights

import (
	"fmt"
	"math"
	"slices"
	"strconv"
	"time"

	"cpa-usage-ranking/internal/leaderboard"
	"cpa-usage-ranking/internal/models"
	"cpa-usage-ranking/internal/reports"
)

type timeBucket struct {
	startStr string
	days     []string
	partial  bool
	final    bool
	covered  bool
}

type bucketAgg struct {
	metrics     reports.Metrics
	cost        leaderboard.ExactCost
	hasPriced   bool
	hasUnpriced bool
}

type modelPeriodAgg struct {
	id               int64
	name             string
	hasCurrent       bool
	current          reports.Metrics
	currentCost      leaderboard.ExactCost
	currentCacheRead int64
	hasPrevious      bool
	previous         reports.Metrics
	activeInBuckets  bool
	hasPrice         bool
	meta             models.PricingMeta
}

// BuildOverview 从不可变内存快照生成最近 366 个 UTC 日的全站概览列式响应。
func (s *Snapshot) BuildOverview() (OverviewResponse, error) {
	if s == nil {
		return OverviewResponse{}, ErrUnavailable
	}
	buckets, err := s.buildBuckets(OverviewDaysCount-1, GranularityDay)
	if err != nil {
		return OverviewResponse{}, err
	}
	n := len(buckets)
	resp := OverviewResponse{
		GeneratedAt: s.GeneratedAt.UTC().Format(time.RFC3339Nano),
		Today:       s.Today,
		DataSince:   s.DataSince,
		CostBasis:   CostBasisCurrentCatalog,
		Starts:      make([]string, n),
		Partial:     make([]bool, n),
		Final:       make([]bool, n),
		Days:        newOverviewDays(n),
	}
	for i, b := range buckets {
		resp.Starts[i] = b.startStr
		resp.Partial[i] = b.partial
		resp.Final[i] = b.final
		if !b.covered {
			continue
		}
		dd := s.Days[b.startStr]
		if dd == nil {
			setOverviewDay(&resp.Days, i, reports.Metrics{}, 0, zeroAggregateCost(s.HasPricing))
			continue
		}
		setOverviewDay(&resp.Days, i, dd.Total, dd.ModelCount, formatAggregateCost(s.HasPricing, dd.HasPricedModel, dd.HasUnpricedModel, dd.TotalCost))
	}
	return resp, nil
}

// ModelsExceedsCellLimit 在仅扫描活跃模型集合的情况下判定 /v1/insights/models 请求是否超出单次格数上限。
func (s *Snapshot) ModelsExceedsCellLimit(q ModelsQuery) (bool, error) {
	if s == nil {
		return false, ErrUnavailable
	}
	if err := validateModelsQuery(q); err != nil {
		return false, err
	}
	rangeDays, err := RangeDays(q.Range)
	if err != nil {
		return false, err
	}
	buckets, err := s.buildBuckets(rangeDays, q.Granularity)
	if err != nil {
		return false, err
	}
	if !q.Top.All {
		return len(buckets)*(q.Top.N+2) > MaxCells, nil
	}
	seriesStart := s.todayDate.AddDate(0, 0, -rangeDays)
	active := make(map[int64]struct{})
	for d := seriesStart; !d.After(s.todayDate); d = d.AddDate(0, 0, 1) {
		ds := d.Format(dayLayout)
		if ds < s.DataSince {
			continue
		}
		dd := s.Days[ds]
		if dd == nil {
			continue
		}
		for _, entry := range dd.Models {
			active[entry.ModelID] = struct{}{}
		}
	}
	// top=all 时 other 为 null，实际返回序列数 = 活跃模型数 + total。
	return len(buckets)*(len(active)+1) > MaxCells, nil
}

// BuildModels 从不可变内存快照生成 /v1/insights/models 的列式响应（前 N、其他、全站合计与完整日汇总）。
func (s *Snapshot) BuildModels(q ModelsQuery) (ModelsResponse, error) {
	if s == nil {
		return ModelsResponse{}, ErrUnavailable
	}
	if err := validateModelsQuery(q); err != nil {
		return ModelsResponse{}, err
	}
	rangeDays, err := RangeDays(q.Range)
	if err != nil {
		return ModelsResponse{}, err
	}
	buckets, err := s.buildBuckets(rangeDays, q.Granularity)
	if err != nil {
		return ModelsResponse{}, err
	}

	currentStartDate := s.todayDate.AddDate(0, 0, -rangeDays)
	previousStartDate := s.todayDate.AddDate(0, 0, -2*rangeDays)
	previousStartStr := previousStartDate.Format(dayLayout)
	previousCovered := previousStartStr >= s.DataSince

	aggs := make(map[int64]*modelPeriodAgg)
	getAgg := func(id int64) *modelPeriodAgg {
		if existing, ok := aggs[id]; ok {
			return existing
		}
		a := &modelPeriodAgg{id: id, name: s.modelName(id)}
		if s.Registry != nil {
			if meta, ok := s.Registry.PricingMeta(id); ok {
				a.hasPrice = true
				a.meta = meta
			}
		}
		aggs[id] = a
		return a
	}

	// 1. 扫描查询区间 [currentStart, today]：区分完整日（不含今天）与全区间活跃模型。
	for d := currentStartDate; !d.After(s.todayDate); d = d.AddDate(0, 0, 1) {
		ds := d.Format(dayLayout)
		if ds < s.DataSince {
			continue
		}
		dd := s.Days[ds]
		if dd == nil {
			continue
		}
		isComplete := ds < s.Today
		for _, entry := range dd.Models {
			a := getAgg(entry.ModelID)
			a.activeInBuckets = true
			if !isComplete {
				continue
			}
			a.hasCurrent = true
			var ok bool
			a.current, ok = reports.AddMetrics(a.current, entry.Metrics)
			if !ok {
				return ModelsResponse{}, fmt.Errorf("metrics overflow accumulating current period for model %d", entry.ModelID)
			}
			if entry.HasPrice {
				a.currentCost.Add(entry.Cost)
			}
			cr := leaderboard.ClampedCacheReadTokens(entry.Metrics)
			if cr > math.MaxInt64-a.currentCacheRead {
				return ModelsResponse{}, fmt.Errorf("cache read token overflow for model %d", entry.ModelID)
			}
			a.currentCacheRead += cr
		}
	}

	// 2. 扫描上一期窗口 [previousStart, currentStart-1] 中不早于 data_since 的日子：
	// 即使上期覆盖不全，这些日子里有用量的模型仍进入 models[]（current 为零值、previous 为 null）；
	// 仅当上期完整落在 data_since 之后时才累加并输出 previous 数值。
	for d := previousStartDate; d.Before(currentStartDate); d = d.AddDate(0, 0, 1) {
		ds := d.Format(dayLayout)
		if ds < s.DataSince {
			continue
		}
		dd := s.Days[ds]
		if dd == nil {
			continue
		}
		for _, entry := range dd.Models {
			a := getAgg(entry.ModelID)
			a.hasPrevious = true
			if previousCovered {
				var ok bool
				a.previous, ok = reports.AddMetrics(a.previous, entry.Metrics)
				if !ok {
					return ModelsResponse{}, fmt.Errorf("metrics overflow accumulating previous period for model %d", entry.ModelID)
				}
			}
		}
	}

	// 3. 数字 top 仅从完整日有用量的模型中选取前 N；top=all 仍包含今天活跃的模型以保持 sum(series)==total。
	candidates := make([]*modelPeriodAgg, 0, len(aggs))
	for _, a := range aggs {
		if q.Top.All {
			if a.activeInBuckets {
				candidates = append(candidates, a)
			}
		} else if a.hasCurrent {
			candidates = append(candidates, a)
		}
	}
	slices.SortFunc(candidates, func(a, b *modelPeriodAgg) int {
		return compareModelAgg(a, b, q.RankBy)
	})

	var seriesModels []*modelPeriodAgg
	includeOther := !q.Top.All
	if q.Top.All {
		seriesModels = candidates
	} else {
		limit := min(q.Top.N, len(candidates))
		seriesModels = candidates[:limit]
	}

	// 单次响应格数按实际输出序列数计算：top=all 为活跃模型数 + total；top=N 为前 N + other + total。
	returnedSeries := len(seriesModels) + 1
	if includeOther {
		returnedSeries++
	}
	if len(buckets)*returnedSeries > MaxCells {
		return ModelsResponse{}, ErrCellLimitExceeded
	}

	numBuckets := len(buckets)
	starts := make([]string, numBuckets)
	partial := make([]bool, numBuckets)
	final := make([]bool, numBuckets)
	totalCols := newColumnarMetrics(numBuckets)
	series := make([]ModelSeries, len(seriesModels))
	seriesIdx := make(map[int64]int, len(seriesModels))
	for i, m := range seriesModels {
		seriesIdx[m.id] = i
		series[i] = ModelSeries{
			Model:           m.name,
			ColumnarMetrics: newColumnarMetrics(numBuckets),
		}
	}
	var otherCols *ColumnarMetrics
	if includeOther {
		cols := newColumnarMetrics(numBuckets)
		otherCols = &cols
	}

	seriesBucket := make([]bucketAgg, len(seriesModels))
	for bi, b := range buckets {
		starts[bi] = b.startStr
		partial[bi] = b.partial
		final[bi] = b.final
		if !b.covered {
			continue
		}
		var totalBucket, otherBucket bucketAgg
		clear(seriesBucket)
		for _, ds := range b.days {
			if ds < s.DataSince {
				continue
			}
			dd := s.Days[ds]
			if dd == nil {
				continue
			}
			for _, entry := range dd.Models {
				if err := addEntryToBucket(&totalBucket, entry); err != nil {
					return ModelsResponse{}, err
				}
				if si, ok := seriesIdx[entry.ModelID]; ok {
					if err := addEntryToBucket(&seriesBucket[si], entry); err != nil {
						return ModelsResponse{}, err
					}
				} else if includeOther {
					if err := addEntryToBucket(&otherBucket, entry); err != nil {
						return ModelsResponse{}, err
					}
				}
			}
		}
		setColumnarCell(&totalCols, bi, totalBucket.metrics, formatAggregateCost(s.HasPricing, totalBucket.hasPriced, totalBucket.hasUnpriced, totalBucket.cost))
		for si, m := range seriesModels {
			setColumnarCell(&series[si].ColumnarMetrics, bi, seriesBucket[si].metrics, formatModelCost(m.hasPrice, seriesBucket[si].cost))
		}
		if includeOther {
			setColumnarCell(otherCols, bi, otherBucket.metrics, formatAggregateCost(s.HasPricing, otherBucket.hasPriced, otherBucket.hasUnpriced, otherBucket.cost))
		}
	}

	// 4. 构建 models[]：取本期与上期（含上期与 data_since 相交部分）的合集，只计完整日；
	// 是否输出 previous 数值仍严格按上期完整覆盖规则判断。
	summaryList := make([]*modelPeriodAgg, 0, len(aggs))
	for _, a := range aggs {
		if a.hasCurrent || a.hasPrevious {
			summaryList = append(summaryList, a)
		}
	}
	slices.SortFunc(summaryList, func(a, b *modelPeriodAgg) int {
		return compareModelAgg(a, b, q.RankBy)
	})

	modelSummaries := make([]ModelSummary, 0, len(summaryList))
	for _, a := range summaryList {
		item := ModelSummary{
			Model:        a.name,
			Current:      formatSummary(a.current),
			FirstSeen:    s.firstSeenPtr(a.id),
			Cost:         formatModelCost(a.hasPrice, a.currentCost),
			CacheSavings: formatCacheSavings(a.hasPrice, a.currentCacheRead, a.meta),
		}
		if previousCovered {
			prev := formatSummary(a.previous)
			item.Previous = &prev
		}
		modelSummaries = append(modelSummaries, item)
	}

	return ModelsResponse{
		GeneratedAt: s.GeneratedAt.UTC().Format(time.RFC3339Nano),
		Today:       s.Today,
		DataSince:   s.DataSince,
		CostBasis:   CostBasisCurrentCatalog,
		Range:       q.Range,
		Granularity: q.Granularity,
		Top:         q.Top.String(),
		RankBy:      q.RankBy,
		Starts:      starts,
		Partial:     partial,
		Final:       final,
		Total:       totalCols,
		Series:      series,
		Other:       otherCols,
		Models:      modelSummaries,
	}, nil
}

// BuildModelDetail 从不可变内存快照生成单个模型的分桶时间序列与完整日汇总。
func (s *Snapshot) BuildModelDetail(modelID int64, modelName string, q ModelDetailQuery) (ModelDetailResponse, error) {
	if s == nil {
		return ModelDetailResponse{}, ErrUnavailable
	}
	if err := validateModelDetailQuery(q); err != nil {
		return ModelDetailResponse{}, err
	}
	rangeDays, err := RangeDays(q.Range)
	if err != nil {
		return ModelDetailResponse{}, err
	}
	buckets, err := s.buildBuckets(rangeDays, q.Granularity)
	if err != nil {
		return ModelDetailResponse{}, err
	}

	var meta models.PricingMeta
	hasPrice := false
	if s.Registry != nil {
		meta, hasPrice = s.Registry.PricingMeta(modelID)
	}

	numBuckets := len(buckets)
	starts := make([]string, numBuckets)
	partial := make([]bool, numBuckets)
	final := make([]bool, numBuckets)
	bucketCols := newColumnarMetrics(numBuckets)

	for bi, b := range buckets {
		starts[bi] = b.startStr
		partial[bi] = b.partial
		final[bi] = b.final
		if !b.covered {
			continue
		}
		var acc bucketAgg
		for _, ds := range b.days {
			if ds < s.DataSince {
				continue
			}
			entry, found := s.findModelDay(ds, modelID)
			if !found {
				continue
			}
			if err := addEntryToBucket(&acc, entry); err != nil {
				return ModelDetailResponse{}, err
			}
		}
		setColumnarCell(&bucketCols, bi, acc.metrics, formatModelCost(hasPrice, acc.cost))
	}

	currentStartDate := s.todayDate.AddDate(0, 0, -rangeDays)
	previousStartDate := s.todayDate.AddDate(0, 0, -2*rangeDays)
	previousCovered := previousStartDate.Format(dayLayout) >= s.DataSince

	var currentMetrics reports.Metrics
	var currentCost leaderboard.ExactCost
	var currentCacheRead int64
	for d := currentStartDate; d.Before(s.todayDate); d = d.AddDate(0, 0, 1) {
		ds := d.Format(dayLayout)
		if ds < s.DataSince {
			continue
		}
		entry, found := s.findModelDay(ds, modelID)
		if !found {
			continue
		}
		var ok bool
		currentMetrics, ok = reports.AddMetrics(currentMetrics, entry.Metrics)
		if !ok {
			return ModelDetailResponse{}, fmt.Errorf("metrics overflow accumulating model %d current period", modelID)
		}
		if entry.HasPrice {
			currentCost.Add(entry.Cost)
		}
		cr := leaderboard.ClampedCacheReadTokens(entry.Metrics)
		if cr > math.MaxInt64-currentCacheRead {
			return ModelDetailResponse{}, fmt.Errorf("cache read token overflow for model %d", modelID)
		}
		currentCacheRead += cr
	}

	var prevSummary *MetricsSummary
	if previousCovered {
		var prevMetrics reports.Metrics
		for d := previousStartDate; d.Before(currentStartDate); d = d.AddDate(0, 0, 1) {
			entry, found := s.findModelDay(d.Format(dayLayout), modelID)
			if !found {
				continue
			}
			var ok bool
			prevMetrics, ok = reports.AddMetrics(prevMetrics, entry.Metrics)
			if !ok {
				return ModelDetailResponse{}, fmt.Errorf("metrics overflow accumulating model %d previous period", modelID)
			}
		}
		formatted := formatSummary(prevMetrics)
		prevSummary = &formatted
	}

	return ModelDetailResponse{
		GeneratedAt:  s.GeneratedAt.UTC().Format(time.RFC3339Nano),
		Today:        s.Today,
		DataSince:    s.DataSince,
		CostBasis:    CostBasisCurrentCatalog,
		Model:        modelName,
		Range:        q.Range,
		Granularity:  q.Granularity,
		Starts:       starts,
		Partial:      partial,
		Final:        final,
		Buckets:      bucketCols,
		Current:      formatSummary(currentMetrics),
		Previous:     prevSummary,
		FirstSeen:    s.firstSeenPtr(modelID),
		Cost:         formatModelCost(hasPrice, currentCost),
		CacheSavings: formatCacheSavings(hasPrice, currentCacheRead, meta),
	}, nil
}

func (s *Snapshot) buildBuckets(rangeDays int, granularity string) ([]timeBucket, error) {
	startDate := s.todayDate.AddDate(0, 0, -rangeDays)
	var buckets []timeBucket
	for cur := startDate; !cur.After(s.todayDate); {
		var end time.Time
		switch granularity {
		case GranularityDay:
			end = cur
		case GranularityWeek:
			// UTC 自然周以周一为起点、周日为终点；首桶按查询起点自然裁切，末桶截断至 today。
			offsetFromMon := (int(cur.Weekday()) + 6) % 7
			end = cur.AddDate(0, 0, 6-offsetFromMon)
		case GranularityMonth:
			end = time.Date(cur.Year(), cur.Month()+1, 1, 0, 0, 0, 0, time.UTC).AddDate(0, 0, -1)
		default:
			return nil, fmt.Errorf("%w: invalid granularity", ErrInvalidParameter)
		}
		if end.After(s.todayDate) {
			end = s.todayDate
		}
		b := timeBucket{
			startStr: cur.Format(dayLayout),
			partial:  end.Equal(s.todayDate),
			final:    true,
			covered:  !end.Before(s.dataSinceDate),
		}
		for d := cur; !d.After(end); d = d.AddDate(0, 0, 1) {
			ds := d.Format(dayLayout)
			b.days = append(b.days, ds)
			if !s.IsDayFinal(ds) {
				b.final = false
			}
		}
		buckets = append(buckets, b)
		if len(buckets) > MaxBuckets {
			return nil, fmt.Errorf("%w: bucket count exceeds %d", ErrInvalidParameter, MaxBuckets)
		}
		cur = end.AddDate(0, 0, 1)
	}
	return buckets, nil
}

func (s *Snapshot) findModelDay(day string, modelID int64) (ModelDayEntry, bool) {
	dd := s.Days[day]
	if dd == nil {
		return ModelDayEntry{}, false
	}
	idx, ok := slices.BinarySearchFunc(dd.Models, modelID, func(e ModelDayEntry, target int64) int {
		if e.ModelID < target {
			return -1
		}
		if e.ModelID > target {
			return 1
		}
		return 0
	})
	if !ok {
		return ModelDayEntry{}, false
	}
	return dd.Models[idx], true
}

func (s *Snapshot) firstSeenPtr(modelID int64) *string {
	day, ok := s.FirstSeen[modelID]
	if !ok || day == "" {
		return nil
	}
	return &day
}

func addEntryToBucket(acc *bucketAgg, entry ModelDayEntry) error {
	var ok bool
	acc.metrics, ok = reports.AddMetrics(acc.metrics, entry.Metrics)
	if !ok {
		return fmt.Errorf("metrics overflow accumulating bucket for model %d", entry.ModelID)
	}
	if entry.HasPrice {
		acc.cost.Add(entry.Cost)
		acc.hasPriced = true
	} else {
		acc.hasUnpriced = true
	}
	return nil
}

func compareModelAgg(a, b *modelPeriodAgg, rankBy string) int {
	if a.hasCurrent != b.hasCurrent {
		if a.hasCurrent {
			return -1
		}
		return 1
	}
	switch rankBy {
	case RankByRequests:
		if c := cmpInt64Desc(a.current.RequestCount, b.current.RequestCount); c != 0 {
			return c
		}
		if c := cmpInt64Desc(a.current.TotalTokens, b.current.TotalTokens); c != 0 {
			return c
		}
	case RankByCost:
		// 有定价的模型排在缺价模型之前；同为有定价时按未舍入精确花费降序。
		if a.hasPrice != b.hasPrice {
			if a.hasPrice {
				return -1
			}
			return 1
		}
		if a.hasPrice {
			if c := b.currentCost.Cmp(a.currentCost); c != 0 {
				return c
			}
		}
		if c := cmpInt64Desc(a.current.TotalTokens, b.current.TotalTokens); c != 0 {
			return c
		}
	default: // tokens
		if c := cmpInt64Desc(a.current.TotalTokens, b.current.TotalTokens); c != 0 {
			return c
		}
		if c := cmpInt64Desc(a.current.RequestCount, b.current.RequestCount); c != 0 {
			return c
		}
	}
	if c := cmpInt64Desc(a.previous.TotalTokens, b.previous.TotalTokens); c != 0 {
		return c
	}
	if a.name < b.name {
		return -1
	}
	if a.name > b.name {
		return 1
	}
	return 0
}

func cmpInt64Desc(a, b int64) int {
	if a > b {
		return -1
	}
	if a < b {
		return 1
	}
	return 0
}

func newOverviewDays(n int) OverviewDays {
	return OverviewDays{
		TotalTokens:      make([]*string, n),
		InputTokens:      make([]*string, n),
		OutputTokens:     make([]*string, n),
		CacheReadTokens:  make([]*string, n),
		CacheWriteTokens: make([]*string, n),
		ReasoningTokens:  make([]*string, n),
		RequestCount:     make([]*string, n),
		SuccessCount:     make([]*string, n),
		TTFTSumMS:        make([]*string, n),
		TTFTSamples:      make([]*string, n),
		LatencySumMS:     make([]*string, n),
		LatencySamples:   make([]*string, n),
		ModelCount:       make([]*string, n),
		Cost:             make([]*string, n),
	}
}

func newColumnarMetrics(n int) ColumnarMetrics {
	return ColumnarMetrics{
		TotalTokens:      make([]*string, n),
		InputTokens:      make([]*string, n),
		OutputTokens:     make([]*string, n),
		CacheReadTokens:  make([]*string, n),
		CacheWriteTokens: make([]*string, n),
		ReasoningTokens:  make([]*string, n),
		RequestCount:     make([]*string, n),
		SuccessCount:     make([]*string, n),
		TTFTSumMS:        make([]*string, n),
		TTFTSamples:      make([]*string, n),
		LatencySumMS:     make([]*string, n),
		LatencySamples:   make([]*string, n),
		Cost:             make([]*string, n),
	}
}

func setOverviewDay(dst *OverviewDays, idx int, m reports.Metrics, modelCount int, cost *string) {
	dst.TotalTokens[idx] = intPtr(m.TotalTokens)
	dst.InputTokens[idx] = intPtr(m.InputTokens)
	dst.OutputTokens[idx] = intPtr(m.OutputTokens)
	dst.CacheReadTokens[idx] = intPtr(m.CacheReadTokens)
	dst.CacheWriteTokens[idx] = intPtr(m.CacheWriteTokens)
	dst.ReasoningTokens[idx] = intPtr(m.ReasoningTokens)
	dst.RequestCount[idx] = intPtr(m.RequestCount)
	dst.SuccessCount[idx] = intPtr(m.SuccessCount)
	dst.TTFTSumMS[idx] = durationPtr(m.TTFTSumMS)
	dst.TTFTSamples[idx] = intPtr(m.TTFTSamples)
	dst.LatencySumMS[idx] = durationPtr(m.LatencySumMS)
	dst.LatencySamples[idx] = intPtr(m.LatencySamples)
	dst.ModelCount[idx] = intPtr(int64(modelCount))
	dst.Cost[idx] = cost
}

func setColumnarCell(dst *ColumnarMetrics, idx int, m reports.Metrics, cost *string) {
	dst.TotalTokens[idx] = intPtr(m.TotalTokens)
	dst.InputTokens[idx] = intPtr(m.InputTokens)
	dst.OutputTokens[idx] = intPtr(m.OutputTokens)
	dst.CacheReadTokens[idx] = intPtr(m.CacheReadTokens)
	dst.CacheWriteTokens[idx] = intPtr(m.CacheWriteTokens)
	dst.ReasoningTokens[idx] = intPtr(m.ReasoningTokens)
	dst.RequestCount[idx] = intPtr(m.RequestCount)
	dst.SuccessCount[idx] = intPtr(m.SuccessCount)
	dst.TTFTSumMS[idx] = durationPtr(m.TTFTSumMS)
	dst.TTFTSamples[idx] = intPtr(m.TTFTSamples)
	dst.LatencySumMS[idx] = durationPtr(m.LatencySumMS)
	dst.LatencySamples[idx] = intPtr(m.LatencySamples)
	dst.Cost[idx] = cost
}

func formatSummary(m reports.Metrics) MetricsSummary {
	return MetricsSummary{
		TotalTokens:      strconv.FormatInt(m.TotalTokens, 10),
		InputTokens:      strconv.FormatInt(m.InputTokens, 10),
		OutputTokens:     strconv.FormatInt(m.OutputTokens, 10),
		CacheReadTokens:  strconv.FormatInt(m.CacheReadTokens, 10),
		CacheWriteTokens: strconv.FormatInt(m.CacheWriteTokens, 10),
		ReasoningTokens:  strconv.FormatInt(m.ReasoningTokens, 10),
		RequestCount:     strconv.FormatInt(m.RequestCount, 10),
		SuccessCount:     strconv.FormatInt(m.SuccessCount, 10),
		TTFTSumMS:        formatDurationMS(m.TTFTSumMS),
		TTFTSamples:      strconv.FormatInt(m.TTFTSamples, 10),
		LatencySumMS:     formatDurationMS(m.LatencySumMS),
		LatencySamples:   strconv.FormatInt(m.LatencySamples, 10),
	}
}

func formatModelCost(hasPrice bool, c leaderboard.ExactCost) *string {
	if !hasPrice {
		return nil
	}
	v := c.FormatUSD()
	return &v
}

func zeroAggregateCost(catalogHasPricing bool) *string {
	if !catalogHasPricing {
		return nil
	}
	v := "0.00"
	return &v
}

func formatAggregateCost(catalogHasPricing, hasPriced, hasUnpriced bool, c leaderboard.ExactCost) *string {
	if !catalogHasPricing {
		return nil
	}
	if hasPriced {
		v := c.FormatUSD()
		return &v
	}
	if hasUnpriced {
		return nil
	}
	v := "0.00"
	return &v
}

func formatCacheSavings(hasPrice bool, cacheReadTokens int64, meta models.PricingMeta) *string {
	if !hasPrice {
		return nil
	}
	v, ok := leaderboard.CacheSavingsUSD(cacheReadTokens, meta)
	if !ok {
		return nil
	}
	return &v
}

func intPtr(v int64) *string {
	s := strconv.FormatInt(v, 10)
	return &s
}

func durationPtr(v float64) *string {
	s := formatDurationMS(v)
	return &s
}

func formatDurationMS(v float64) string {
	if v <= 0 {
		v = 0
	}
	return strconv.FormatFloat(v, 'f', 3, 64)
}
