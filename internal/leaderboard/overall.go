package leaderboard

import (
	"cmp"
	"context"
	"math"
	"slices"

	"cpa-usage-ranking/internal/models"
	"cpa-usage-ranking/internal/periods"
	"cpa-usage-ranking/internal/reports"
	"cpa-usage-ranking/internal/statistics"
)

const (
	// 综合总榜四项满分（单位：百分之一分，总计 10000 = 100.00 分）。
	overallUsageMaxPts       = 4000.0
	overallReliabilityMaxPts = 2800.0
	overallSpeedMaxPts       = 1800.0
	overallCacheMaxPts       = 1400.0

	// 等效算力与场景期望缓存率参数（基于目录中位输出/缓存物理权重）。
	cacheReadWorkWeight      = 0.10
	unclassifiedWorkWeight   = 0.10 // 省略 input/output 分类时的保守折算，保证删除分类绝不增分
	outputWorkWeight         = 5.0
	cacheExpectationMaxRate  = 0.94
	cacheExpectationHalfInp  = 8000.0
	cacheExpectationOutSlope = 4.0

	// 无量纲规模前沿对数归一化参数（抗长尾稀释与单巨鲸截尾）。
	usageFloorDay          = 80_000_000.0
	usageFloorWeek         = 250_000_000.0
	usageFloorMonth        = 600_000_000.0
	usageFloorLong         = 800_000_000.0
	usageLeaderWinsorRatio = 4.0
	usageLogScaleLambda    = 500.0

	// 高可用敏感可靠性曲线、定标参考集门槛与非补偿失稳护栏。
	reliabilityLinearWeight  = 0.40
	reliabilityConvexWeight  = 0.60
	reliabilityFailureScale  = 0.05
	reliabilityGuardFloor    = 0.65
	reliabilityGuardExponent = 0.85
	calibrationMinWilson     = 0.65
	calibrationMinSuccesses  = 30

	// 分层间接标准化响应（LOO Observed-to-Expected + 层次经验贝叶斯收缩）。
	modelBaselinePriorSamples = 50.0
	modelSeatWeightCap        = 500.0 // 限制单席位对模型基线的最大投票权重，避免超大户垄断基准
	speedSeatPriorSamples     = 30.0
	speedPeerPriorWeight      = 100.0 // 同模型同行对比置信度先验；无同模型同行时向中性 O/E=1 强收缩，防冷门/免费模型独占刷速
	speedNoPeerConfidence     = 0.25  // 零同模型同行时跨模型先验仅保留 25% 偏离置信度，保留速度单调性但杜绝凭空刷高分
	defaultGlobalTTFTMS       = 3000.0
	defaultGlobalLatencyMS    = 10000.0
	defaultModelTTFTLoad      = 20000.0
	defaultModelLatencyLoad   = 40000.0
	ttftLoadSmoothing         = 10000.0
	latencyLoadSmoothing      = 20000.0
	minLoadFactor             = 0.50
	maxLoadFactor             = 2.50
	ttftSpeedShare            = 0.70
	latencySpeedShare         = 0.30

	// 场景校准缓存效率与样本成熟度门控。
	cachePriorInputTokens    = 500_000.0
	cacheMinExpectedMissRate = 0.02
	nonCacheableNeutralScore = 0.50
	maturityHalfSuccesses    = 60.0
	maturityHalfWorkUnits    = 3_000_000.0
)

type modelRow struct {
	modelID   int64
	tier      float64
	reqCount  int64
	ttftMean  float64
	ttftValid bool
	ttftCount int64
	ttftVote  float64 // 供模型基线使用的截顶样本权重（参与定标席位 >0）
	latMean   float64
	latValid  bool
	latCount  int64
	latVote   float64
	qTTFT     float64
	qLat      float64
}

type seatPrepared struct {
	candidate                *candidate
	rows                     []modelRow
	workUnits                float64
	cacheableInput           float64
	cacheableRead            float64
	expectedCacheRead        float64
	cacheableUnclassified    float64
	cacheableUnclassifiedExp float64
	nonCacheableInput        float64
	nonCacheableObserved     float64
	nonCacheableUnclassified float64
	calibrationEligible      bool
}

// baselinePool 保存某模型所有合规定标席位的延迟与负载前缀/后缀均值统计，
// 支持任意席位规模下 O(1) 无精度退化、无溢出的精确留一（Leave-One-Out）基准查询。
type baselinePool struct {
	tier       float64
	ttftSeats  []seatSampleEntry
	latSeats   []seatSampleEntry
	ttftLookup map[int64]int
	latLookup  map[int64]int
	ttftPreM   []weightedMean
	ttftSufM   []weightedMean
	ttftPreL   []weightedMean
	ttftSufL   []weightedMean
	latPreM    []weightedMean
	latSufM    []weightedMean
	latPreL    []weightedMean
	latSufL    []weightedMean
	finalized  bool
}

type seatSampleEntry struct {
	seatID int64
	mean   float64
	load   float64
	weight float64
}

// weightedMean 在非负有限 float64 范围内做防溢出且保留微小贡献的加权均值累计，支持两段无损合并。
type weightedMean struct {
	mean   float64
	weight float64
}

func (w *weightedMean) add(value, weight float64) {
	if value < 0 || weight <= 0 || math.IsNaN(value) || math.IsInf(value, 0) || math.IsNaN(weight) || math.IsInf(weight, 0) {
		return
	}
	next := w.weight + weight
	if next <= 0 || math.IsInf(next, 0) {
		return
	}
	if w.weight == 0 {
		w.mean = value
		w.weight = weight
		return
	}
	oldShare := w.weight / next
	newShare := weight / next
	if value >= w.mean {
		w.mean = w.mean + (value-w.mean)*newShare
	} else {
		w.mean = value + (w.mean-value)*oldShare
	}
	w.weight = next
}

func combineWeightedMean(a, b weightedMean) weightedMean {
	if a.weight <= 0 {
		return b
	}
	if b.weight <= 0 {
		return a
	}
	out := a
	out.add(b.mean, b.weight)
	return out
}

// finalize 构建前缀/后缀加权均值数组，使任意大规模池（无论是否超过 256 席位或存在极端耗时差）
// 都能在 O(1) 内无减法误差地精确排除任意单席位。
func (p *baselinePool) finalize() {
	if p.finalized {
		return
	}
	p.finalized = true
	p.ttftLookup, p.ttftPreM, p.ttftSufM, p.ttftPreL, p.ttftSufL = buildPrefixSuffix(p.ttftSeats)
	p.latLookup, p.latPreM, p.latSufM, p.latPreL, p.latSufL = buildPrefixSuffix(p.latSeats)
}

func buildPrefixSuffix(entries []seatSampleEntry) (map[int64]int, []weightedMean, []weightedMean, []weightedMean, []weightedMean) {
	n := len(entries)
	if n == 0 {
		return nil, nil, nil, nil, nil
	}
	// 调用方通常已按 seatID 升序追加，先线性验证有序性，仅在乱序时才排序。
	ordered := true
	for i := 1; i < n; i++ {
		if entries[i].seatID < entries[i-1].seatID {
			ordered = false
			break
		}
	}
	if !ordered {
		slices.SortFunc(entries, func(a, b seatSampleEntry) int { return cmp.Compare(a.seatID, b.seatID) })
	}
	lookup := make(map[int64]int, n)
	preM := make([]weightedMean, n+1)
	sufM := make([]weightedMean, n+1)
	preL := make([]weightedMean, n+1)
	sufL := make([]weightedMean, n+1)
	for i := 0; i < n; i++ {
		e := entries[i]
		lookup[e.seatID] = i
		preM[i+1] = preM[i]
		preM[i+1].add(e.mean, e.weight)
		preL[i+1] = preL[i]
		preL[i+1].add(e.load, e.weight)
	}
	for i := n - 1; i >= 0; i-- {
		e := entries[i]
		sufM[i] = sufM[i+1]
		sufM[i].add(e.mean, e.weight)
		sufL[i] = sufL[i+1]
		sufL[i].add(e.load, e.weight)
	}
	return lookup, preM, sufM, preL, sufL
}

// peerTTFT / peerLat 使用前缀+后缀合并在 O(1) 内精确扣除 seatID 自身贡献（Leave-One-Out），
// 无浮点大数相减失真，且返回除自身外同模型同行的总权重 peerW。
func (p *baselinePool) peerTTFT(seatID int64, priorMean float64) (mean, load, peerW float64) {
	return peerBaselineFromPrefixSuffix(p.ttftLookup, p.ttftPreM, p.ttftSufM, p.ttftPreL, p.ttftSufL, seatID, priorMean, defaultModelTTFTLoad)
}

func (p *baselinePool) peerLat(seatID int64, priorMean float64) (mean, load, peerW float64) {
	return peerBaselineFromPrefixSuffix(p.latLookup, p.latPreM, p.latSufM, p.latPreL, p.latSufL, seatID, priorMean, defaultModelLatencyLoad)
}

func peerBaselineFromPrefixSuffix(lookup map[int64]int, preM, sufM, preL, sufL []weightedMean, seatID int64, priorMean, defaultLoad float64) (mean, load, peerW float64) {
	var peerM, peerL weightedMean
	n := len(preM) - 1
	if n > 0 {
		if idx, ok := lookup[seatID]; ok {
			peerM = combineWeightedMean(preM[idx], sufM[idx+1])
			peerL = combineWeightedMean(preL[idx], sufL[idx+1])
		} else {
			peerM = preM[n]
			peerL = preL[n]
		}
	}
	var combined weightedMean
	if peerM.weight > 0 && peerM.mean > 0 {
		combined.add(peerM.mean, peerM.weight)
		peerW = peerM.weight
	}
	if peerL.weight > 0 {
		load = peerL.mean
	} else {
		load = defaultLoad
	}
	combined.add(priorMean, modelBaselinePriorSamples)
	if combined.weight > 0 && combined.mean > 0 {
		return combined.mean, load, peerW
	}
	return priorMean, load, 0
}

func relativeTierFactor(tier, anchor float64) float64 {
	if anchor <= 0 {
		anchor = 1.0
	}
	rel := tier / anchor
	if rel < 0.25 {
		return 0.25
	}
	return rel
}

// scoreOverallAndCost 实现公平场景与算力校准综合总分（FCIS）与精确总价（cost）联合计算：
// 单次提取并守恒校验每个席位的按模型明细行，同时服务于 FCIS 与 cost，消除重复遍历与排序开销。
// 所有浮点统计均先按稳定 ID 升序遍历，并定期响应 ctx 取消，保证结果确定且有界。
func scoreOverallAndCost(ctx context.Context, all []*candidate, s statistics.Snapshot, registry *models.Registry) error {
	if len(all) == 0 {
		return nil
	}
	// 调用方通常已按 id 升序排列；保险检查确保确定性且避免重复排序。
	sorted := true
	for i := 1; i < len(all); i++ {
		if all[i].id < all[i-1].id {
			sorted = false
			break
		}
	}
	if !sorted {
		slices.SortFunc(all, func(a, b *candidate) int { return cmp.Compare(a.id, b.id) })
	}

	prepared := make([]seatPrepared, len(all))
	baselines := make(map[int64]*baselinePool)
	hasPricing := registry.HasPricing()

	// O(N) 标量跟踪合规定标样本的 Top-2 工作量，替代原有的全量 O(N log N) 排序与切片分配。
	var calibWorkCount int
	var top1Work, top2Work float64

	for i, c := range all {
		if i&255 == 0 {
			if err := ctx.Err(); err != nil {
				return err
			}
		}
		rawRows := extractModelRows(c.metrics, s.ModelRows[c.id])
		if hasPricing {
			c.cost = computeSeatCost(rawRows, registry)
		}
		sp := prepareSeatRows(c, rawRows, registry, baselines)
		prepared[i] = sp

		if sp.calibrationEligible && sp.workUnits > 0 {
			calibWorkCount++
			if sp.workUnits >= top1Work {
				top2Work = top1Work
				top1Work = sp.workUnits
			} else if sp.workUnits > top2Work {
				top2Work = sp.workUnits
			}
		}
	}

	// 逐模型检查各基线池是否有除 seatID 外的合规定标同行，用以计算完全独立于被评估席位的留一 tauAnchor。
	for _, b := range baselines {
		b.finalize()
	}

	// 全局响应先验使用每个席位按固定基线锚点 1.0 归一化的速度（observed / max(0.25, tier)），
	// 从而彻底解耦 tauAnchor 与全局先验，使任意席位删除/增删模型均无法通过改变 tauAnchor 操纵自身基准。
	calibTTFTNorm := make([]idFloat, 0, len(all))
	calibLatNorm := make([]idFloat, 0, len(all))
	fallbackTTFTNorm := make([]idFloat, 0, len(all))
	fallbackLatNorm := make([]idFloat, 0, len(all))

	for i := range prepared {
		sp := &prepared[i]
		c := sp.candidate
		succ := clampInt64(c.metrics.SuccessCount, 0, c.metrics.RequestCount)
		var ttftNorm, latNorm weightedMean
		for _, row := range sp.rows {
			relTier := relativeTierFactor(row.tier, 1.0)
			if row.ttftValid {
				ttftNorm.add(row.ttftMean/relTier, float64(row.ttftCount))
			}
			if row.latValid {
				latNorm.add(row.latMean/relTier, float64(row.latCount))
			}
		}
		if sp.calibrationEligible {
			if ttftNorm.weight > 0 && ttftNorm.mean > 0 && !math.IsInf(ttftNorm.mean, 0) {
				calibTTFTNorm = append(calibTTFTNorm, idFloat{id: c.id, val: ttftNorm.mean})
			}
			if latNorm.weight > 0 && latNorm.mean > 0 && !math.IsInf(latNorm.mean, 0) {
				calibLatNorm = append(calibLatNorm, idFloat{id: c.id, val: latNorm.mean})
			}
		} else if succ > 0 {
			if ttftNorm.weight > 0 && ttftNorm.mean > 0 && !math.IsInf(ttftNorm.mean, 0) {
				fallbackTTFTNorm = append(fallbackTTFTNorm, idFloat{id: c.id, val: ttftNorm.mean})
			}
			if latNorm.weight > 0 && latNorm.mean > 0 && !math.IsInf(latNorm.mean, 0) {
				fallbackLatNorm = append(fallbackLatNorm, idFloat{id: c.id, val: latNorm.mean})
			}
		}
	}

	ttftRefSlice := calibTTFTNorm
	if len(ttftRefSlice) == 0 {
		ttftRefSlice = fallbackTTFTNorm
	}
	latRefSlice := calibLatNorm
	if len(latRefSlice) == 0 {
		latRefSlice = fallbackLatNorm
	}
	slices.SortFunc(ttftRefSlice, func(a, b idFloat) int { return cmpFloat(a.val, b.val) })
	slices.SortFunc(latRefSlice, func(a, b idFloat) int { return cmpFloat(a.val, b.val) })

	ttftRefIndex := make(map[int64]int, len(ttftRefSlice))
	for idx, item := range ttftRefSlice {
		ttftRefIndex[item.id] = idx
	}
	latRefIndex := make(map[int64]int, len(latRefSlice))
	for idx, item := range latRefSlice {
		latRefIndex[item.id] = idx
	}

	workRef := computeUsageFrontierTop2(calibWorkCount, top1Work, top2Work, s.Kind)
	logDenom := math.Log1p(usageLogScaleLambda)

	for i := range prepared {
		if i&255 == 0 {
			if err := ctx.Err(); err != nil {
				return err
			}
		}
		sp := &prepared[i]
		c := sp.candidate

		// 1. 无量纲抗长尾稀释、抗巨鲸对数规模分 U_i in [0, 1]
		var uNorm float64
		if sp.workUnits > 0 && workRef > 0 {
			if sp.workUnits >= workRef {
				uNorm = 1.0
			} else {
				uNorm = math.Log1p(usageLogScaleLambda*(sp.workUnits/workRef)) / logDenom
			}
		}

		// 2. 高可用敏感可靠性分 Q_rel in [0, 1]（基于双侧 95% Wilson 下界）
		wLB := c.wilson
		qRel := reliabilityLinearWeight*wLB + reliabilityConvexWeight/(1.0+(1.0-wLB)/reliabilityFailureScale)

		// 3. 留一（Leave-One-Out）分层间接标准化响应分 Q_spd in [0, 1]
		// 全局先验按目录中性档位 1.0 归一化后再以 nPeer/(nPeer+3) 向默认常数收缩，完全不受被评估席位自身模型集合影响。
		ttftSkip, hasTTFTInRef := ttftRefIndex[c.id]
		if !hasTTFTInRef {
			ttftSkip = -1
		}
		latSkip, hasLatInRef := latRefIndex[c.id]
		if !hasLatInRef {
			latSkip = -1
		}
		nTTFTPeer := len(ttftRefSlice)
		if hasTTFTInRef {
			nTTFTPeer--
		}
		nLatPeer := len(latRefSlice)
		if hasLatInRef {
			nLatPeer--
		}
		peerGlobalTTFT := shrinkGlobalPrior(medianExcludingAt(ttftRefSlice, ttftSkip, defaultGlobalTTFTMS), defaultGlobalTTFTMS, nTTFTPeer)
		peerGlobalLat := shrinkGlobalPrior(medianExcludingAt(latRefSlice, latSkip, defaultGlobalLatencyMS), defaultGlobalLatencyMS, nLatPeer)
		qSpd := computeStandardizedSpeed(sp, baselines, peerGlobalTTFT, peerGlobalLat)

		// 4. 场景与模型缓存能力校准效率分 Q_cch in [0, 1]
		qCch := computeCacheEfficiency(sp)

		// 5. 统计样本成熟度门控 M_i（仅依赖绝对有效样本量，不随周期日历跨度膨胀）
		succ := clampInt64(c.metrics.SuccessCount, 0, c.metrics.RequestCount)
		succF := float64(succ)
		maturity := (succF / (succF + maturityHalfSuccesses)) * (sp.workUnits / (sp.workUnits + maturityHalfWorkUnits))

		// 6. 非补偿严重失稳护栏 R_guard
		rGuard := 1.0
		if wLB < reliabilityGuardFloor {
			rGuard = math.Pow(wLB/reliabilityGuardFloor, reliabilityGuardExponent)
		}

		uPts := roundHundredths(overallUsageMaxPts * rGuard * uNorm)
		sPts := roundHundredths(overallReliabilityMaxPts * rGuard * maturity * qRel)
		tPts := roundHundredths(overallSpeedMaxPts * rGuard * maturity * qSpd)
		cPts := roundHundredths(overallCacheMaxPts * rGuard * maturity * qCch)
		c.score = uPts + sPts + tPts + cPts
	}
	return nil
}

type idFloat struct {
	id  int64
	val float64
}

// shrinkGlobalPrior 在极小同行规模（nPeer 很小）时将跨模型全局先验向平台合理默认常数平稳收缩，
// 避免仅剩 1~2 名极端快/慢同行时把冷门模型的无同行先验拉到极端失真区间。
func shrinkGlobalPrior(peerMed, fallback float64, nPeer int) float64 {
	if nPeer <= 0 || peerMed <= 0 || math.IsNaN(peerMed) || math.IsInf(peerMed, 0) {
		return fallback
	}
	const priorSeats = 3.0
	w := float64(nPeer) / (float64(nPeer) + priorSeats)
	return w*peerMed + (1.0-w)*fallback
}

// medianExcludingAt 在已升序排序的切片中 O(1) 算出排除 skipIdx 后的正中位数，实现全局先验的留一隔离。
func medianExcludingAt(sorted []idFloat, skipIdx int, fallback float64) float64 {
	n := len(sorted)
	if n == 0 {
		return fallback
	}
	eff := n
	if skipIdx >= 0 && skipIdx < n {
		eff = n - 1
	} else {
		skipIdx = -1
	}
	if eff == 0 {
		return fallback
	}
	at := func(pos int) float64 {
		if skipIdx >= 0 && pos >= skipIdx {
			return sorted[pos+1].val
		}
		return sorted[pos].val
	}
	med := at(eff / 2)
	if eff%2 == 0 {
		lower := at(eff/2 - 1)
		med = lower + (med-lower)/2
	}
	if med <= 0 || math.IsNaN(med) || math.IsInf(med, 0) {
		return fallback
	}
	return med
}

func prepareSeatRows(c *candidate, rawRows []rawModelEntry, registry *models.Registry, baselines map[int64]*baselinePool) seatPrepared {
	succTotal := clampInt64(c.metrics.SuccessCount, 0, c.metrics.RequestCount)
	calibEligible := c.wilson >= calibrationMinWilson && succTotal >= calibrationMinSuccesses

	sp := seatPrepared{
		candidate:           c,
		rows:                make([]modelRow, 0, len(rawRows)),
		calibrationEligible: calibEligible,
	}
	for _, entry := range rawRows {
		meta := lookupScoringMeta(registry, entry.modelID)
		m := entry.metrics

		req := max(int64(0), m.RequestCount)
		inp := max(int64(0), m.InputTokens)
		out := max(int64(0), m.OutputTokens)
		cr := clampInt64(m.CacheReadTokens, 0, inp)
		reas := clampInt64(m.ReasoningTokens, 0, out)
		var unclassified int64
		if m.TotalTokens > inp && m.TotalTokens-inp > out {
			unclassified = m.TotalTokens - inp - out
		}

		reqDiv := float64(max(int64(1), req))
		inpF := float64(inp)
		outF := float64(out)
		crF := float64(cr)
		reasF := float64(reas)

		// 算力与预填充负载分类严格由稳定目录 meta.CacheCapable 决定，不因单次 cr: 0->1 切换分支，
		// 防止非缓存模型首次出现缓存命中时等效算力骤降。
		var effInp float64
		var effTTFTInput float64
		if meta.CacheCapable {
			if inp > 0 {
				avgInp := inpF / reqDiv
				piExp := expectedCacheRate(avgInp, outF/inpF)
				effInp = inpF * (1.0 - (1.0-cacheReadWorkWeight)*piExp)
				effTTFTInput = inpF * (1.0 - 0.85*piExp)
				sp.cacheableInput += inpF
				sp.cacheableRead += crF
				sp.expectedCacheRead += inpF * piExp
			}
			if unclassified > 0 {
				uF := float64(unclassified)
				piU := expectedCacheRate((inpF+uF)/reqDiv, outF/(inpF+uF))
				sp.cacheableUnclassified += uF
				sp.cacheableUnclassifiedExp += uF * piU
			}
		} else {
			effInp = inpF
			effTTFTInput = inpF
			if inp > 0 {
				sp.nonCacheableInput += inpF
				sp.nonCacheableObserved += crF
			}
			if unclassified > 0 {
				sp.nonCacheableUnclassified += float64(unclassified)
			}
		}

		// 未分类余量（省略 input/output）按保守权重 0.10x 折算，确保删除字段分类绝不会比诚实上报得分更高。
		sp.workUnits += meta.TierFactor * (effInp + unclassifiedWorkWeight*float64(unclassified) + outputWorkWeight*outF)

		qTTFT := (effTTFTInput + 2.0*reasF) / reqDiv
		qLat := qTTFT + 4.0*(outF/reqDiv)

		row := modelRow{
			modelID:  entry.modelID,
			tier:     meta.TierFactor,
			reqCount: req,
			qTTFT:    qTTFT,
			qLat:     qLat,
		}
		if tSamples := clampInt64(m.TTFTSamples, 0, req); tSamples > 0 && m.TTFTSumMS > 0 && !math.IsNaN(m.TTFTSumMS) && !math.IsInf(m.TTFTSumMS, 0) {
			if mean := m.TTFTSumMS / float64(tSamples); mean > 0 && !math.IsNaN(mean) && !math.IsInf(mean, 0) {
				row.ttftMean = mean
				row.ttftCount = tSamples
				row.ttftValid = true
			}
		}
		if lSamples := clampInt64(m.LatencySamples, 0, req); lSamples > 0 && m.LatencySumMS > 0 && !math.IsNaN(m.LatencySumMS) && !math.IsInf(m.LatencySumMS, 0) {
			if mean := m.LatencySumMS / float64(lSamples); mean > 0 && !math.IsNaN(mean) && !math.IsInf(mean, 0) {
				row.latMean = mean
				row.latCount = lSamples
				row.latValid = true
			}
		}

		b := baselines[entry.modelID]
		if b == nil {
			b = &baselinePool{tier: meta.TierFactor}
			baselines[entry.modelID] = b
		}
		// 仅合规定标席位向模型基线投票，且单席位权重上限截顶在 modelSeatWeightCap，防止单大户或异常席位操控基准。
		if calibEligible {
			if row.ttftValid {
				vote := math.Min(float64(row.ttftCount), modelSeatWeightCap)
				row.ttftVote = vote
				b.ttftSeats = append(b.ttftSeats, seatSampleEntry{seatID: c.id, mean: row.ttftMean, load: row.qTTFT, weight: vote})
			}
			if row.latValid {
				vote := math.Min(float64(row.latCount), modelSeatWeightCap)
				row.latVote = vote
				b.latSeats = append(b.latSeats, seatSampleEntry{seatID: c.id, mean: row.latMean, load: row.qLat, weight: vote})
			}
		}

		sp.rows = append(sp.rows, row)
	}
	return sp
}

type rawModelEntry struct {
	modelID int64
	metrics reports.Metrics
}

// extractModelRows 返回按 modelID 升序排列的明细行；并校验明细整数计数守恒（不得超过 total）。
// 若明细不守恒或发生累加溢出，则整体安全降级为 modelID=0 总计行；若存在已结单日未归属余量，
// 仅把未覆盖的合法差额归入 modelID=0 中性兜底行，绝不与 model_id>0 明细重复叠加。
func extractModelRows(total reports.Metrics, byModel map[int64]reports.Metrics) []rawModelEntry {
	if len(byModel) == 0 {
		return []rawModelEntry{{modelID: 0, metrics: total}}
	}
	// 单模型快路径（生产高频情形）：零 ids 切片分配、零排序。
	if len(byModel) == 1 {
		for id, m := range byModel {
			if id <= 0 || m.RequestCount <= 0 {
				return []rawModelEntry{{modelID: 0, metrics: total}}
			}
			if !conservesMetrics(m, total) {
				return []rawModelEntry{{modelID: 0, metrics: total}}
			}
			rem := subtractMetrics(total, m)
			if rem.RequestCount > 0 {
				return []rawModelEntry{{modelID: 0, metrics: rem}, {modelID: id, metrics: m}}
			}
			if rem.TotalTokens > 0 {
				return []rawModelEntry{{modelID: 0, metrics: total}}
			}
			return []rawModelEntry{{modelID: id, metrics: m}}
		}
	}
	ids := make([]int64, 0, len(byModel))
	for id, m := range byModel {
		if id > 0 && m.RequestCount > 0 {
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 {
		return []rawModelEntry{{modelID: 0, metrics: total}}
	}
	slices.Sort(ids)

	rows := make([]rawModelEntry, 0, len(ids)+1)
	var sum reports.Metrics
	for _, id := range ids {
		m := byModel[id]
		merged, ok := reports.AddMetrics(sum, m)
		if !ok {
			// 明细求和溢出时拒绝采用未校验的超额明细，统一降级为权威 model_id=0 总计行。
			return []rawModelEntry{{modelID: 0, metrics: total}}
		}
		sum = merged
		rows = append(rows, rawModelEntry{modelID: id, metrics: m})
	}

	// 整数域守恒校验：若明细任一计数超过 model_id=0 总计，说明明细与总计不一致，安全降级至总计行。
	if !conservesMetrics(sum, total) {
		return []rawModelEntry{{modelID: 0, metrics: total}}
	}

	rem := subtractMetrics(total, sum)
	if rem.RequestCount > 0 {
		rows = append([]rawModelEntry{{modelID: 0, metrics: rem}}, rows...)
	} else if rem.TotalTokens > 0 {
		// 仅有未归属 Token 但无对应剩余请求数说明明细与总计不一致，统一回退总计行而不伪造请求。
		return []rawModelEntry{{modelID: 0, metrics: total}}
	}
	return rows
}

func conservesMetrics(sum, total reports.Metrics) bool {
	return sum.TotalTokens <= total.TotalTokens &&
		sum.InputTokens <= total.InputTokens &&
		sum.OutputTokens <= total.OutputTokens &&
		sum.CacheReadTokens <= total.CacheReadTokens &&
		sum.CacheWriteTokens <= total.CacheWriteTokens &&
		sum.ReasoningTokens <= total.ReasoningTokens &&
		sum.RequestCount <= total.RequestCount &&
		sum.SuccessCount <= total.SuccessCount &&
		sum.TTFTSamples <= total.TTFTSamples &&
		sum.LatencySamples <= total.LatencySamples
}

func subtractMetrics(total, sum reports.Metrics) reports.Metrics {
	return reports.Metrics{
		TotalTokens:      total.TotalTokens - sum.TotalTokens,
		InputTokens:      total.InputTokens - sum.InputTokens,
		OutputTokens:     total.OutputTokens - sum.OutputTokens,
		CacheReadTokens:  total.CacheReadTokens - sum.CacheReadTokens,
		CacheWriteTokens: total.CacheWriteTokens - sum.CacheWriteTokens,
		ReasoningTokens:  total.ReasoningTokens - sum.ReasoningTokens,
		RequestCount:     total.RequestCount - sum.RequestCount,
		SuccessCount:     total.SuccessCount - sum.SuccessCount,
		TTFTSumMS:        subClampFloat(total.TTFTSumMS, sum.TTFTSumMS),
		TTFTSamples:      total.TTFTSamples - sum.TTFTSamples,
		LatencySumMS:     subClampFloat(total.LatencySumMS, sum.LatencySumMS),
		LatencySamples:   total.LatencySamples - sum.LatencySamples,
	}
}

func computeCacheEfficiency(sp *seatPrepared) float64 {
	// 当整席位完全未上报 input_tokens 时直接返回 0（不得给完全省略输入分类的席位发放任何缓存先验分）。
	if sp.cacheableInput <= 0 && sp.nonCacheableInput <= 0 {
		return 0
	}
	var qCacheable float64
	if sp.cacheableInput > 0 {
		// 仅使用已分类输入的真实缓存先验 + 将未分类余量视为“零缓存命中的保守输入”计入汇总，
		// 既保证全部缺失 input_tokens 时返回 0，也确保局部省略某低缓存率模型行的 input_tokens 绝不涨分。
		effCacheDenom := sp.cacheableInput + sp.cacheableUnclassified
		piExp := (sp.expectedCacheRead + sp.cacheableUnclassifiedExp) / effCacheDenom
		rHat := (sp.cacheableRead + cachePriorInputTokens*piExp) / (effCacheDenom + cachePriorInputTokens)
		oeMiss := (1.0 - rHat) / math.Max(cacheMinExpectedMissRate, 1.0-piExp)
		qCacheable = 1.0 / (1.0 + oeMiss)
	}
	var qNonCacheable float64
	if sp.nonCacheableInput > 0 {
		// 目录标记不支持缓存的模型保持 0.50 中性保底；若实测出现缓存命中，仅做单调正向加成，绝不跌破 0.50。
		obsRate := math.Min(1.0, sp.nonCacheableObserved/sp.nonCacheableInput)
		qNonCacheable = nonCacheableNeutralScore + (1.0-nonCacheableNeutralScore)*obsRate
	}
	effCacheInput := sp.cacheableInput + sp.cacheableUnclassified
	denom := effCacheInput + sp.nonCacheableInput + sp.nonCacheableUnclassified
	if denom <= 0 {
		return 0
	}
	return (sp.cacheableInput*qCacheable + sp.nonCacheableInput*qNonCacheable) / denom
}

func computeStandardizedSpeed(sp *seatPrepared, baselines map[int64]*baselinePool, peerGlobalTTFT, peerGlobalLat float64) float64 {
	reqTotal := max(int64(0), sp.candidate.metrics.RequestCount)
	succ := clampInt64(sp.candidate.metrics.SuccessCount, 0, reqTotal)
	if succ <= 0 || reqTotal <= 0 {
		return 0
	}

	reqTotalF := float64(reqTotal)
	succRatio := float64(succ) / reqTotalF
	seatID := sp.candidate.id

	// 逐模型独立固定槽位 + 保守部分覆盖单调门控：
	// 1. 每个模型行按其固定请求份额（row.reqCount / reqTotal）独立评分，TTFT(70%) 与 E2E(30%) 严格隔离。
	// 2. 通过 channelSpeedContribution 保证：对任意模型、任意通道，删除任意数量慢样本（哪怕耗时趋于无穷）绝不提高得分：
	//    - 全量覆盖该模型全部上报请求（samples >= row.reqCount > 0，因上报允许失败请求同时附带耗时）时，映射为 cov * (0.20 + 0.80*qOE) ∈ [cov*0.20, cov*1.00]；
	//    - 仅部分覆盖（samples < row.reqCount）时，映射为 cov * 0.20（与剩余观测均值无关），既保留混合流式合理基础分，
	//      又确保无论是否包含失败请求耗时，从全量覆盖或部分覆盖删样本均严格降分。
	var score float64
	for _, row := range sp.rows {
		if row.reqCount <= 0 {
			continue
		}
		b := baselines[row.modelID]
		if b == nil {
			continue
		}
		rowShare := float64(row.reqCount) / reqTotalF
		rowReqF := float64(row.reqCount)
		rowCovTTFT := math.Min(1.0, float64(row.ttftCount)/rowReqF) * succRatio
		rowCovLat := math.Min(1.0, float64(row.latCount)/rowReqF) * succRatio

		relTier := relativeTierFactor(b.tier, 1.0)

		var rowScore float64
		if row.ttftValid {
			priorTTFT := safeScale(peerGlobalTTFT, relTier)
			peerM, peerL, peerW := b.peerTTFT(seatID, priorTTFT)
			if peerM > 0 {
				phi := clampFloat((ttftLoadSmoothing+row.qTTFT)/(ttftLoadSmoothing+peerL), minLoadFactor, maxLoadFactor)
				if qTTFT, ok := singleRowSpeedScore(row.ttftMean, safeScale(peerM, phi), float64(row.ttftCount), peerConfidence(peerW)); ok {
					rowScore += ttftSpeedShare * channelSpeedContribution(row.ttftCount, row.reqCount, rowCovTTFT, qTTFT)
				}
			}
		}
		if row.latValid {
			priorLat := safeScale(peerGlobalLat, relTier)
			peerM, peerL, peerW := b.peerLat(seatID, priorLat)
			if peerM > 0 {
				phi := clampFloat((latencyLoadSmoothing+row.qLat)/(latencyLoadSmoothing+peerL), minLoadFactor, maxLoadFactor)
				if qLat, ok := singleRowSpeedScore(row.latMean, safeScale(peerM, phi), float64(row.latCount), peerConfidence(peerW)); ok {
					rowScore += latencySpeedShare * channelSpeedContribution(row.latCount, row.reqCount, rowCovLat, qLat)
				}
			}
		}
		score += rowShare * rowScore
	}
	return score
}

const partialTimingFloor = 0.20 // 非全量覆盖时的保守无均值基线，也是全量覆盖 O/E 映射的严格下界

// channelSpeedContribution 保证在同一模型同一通道内，删除任意慢样本（哪怕耗时趋于无穷）绝不提高得分：
//   - 当完整覆盖该模型全部上报请求（samples >= reqCount 且 reqCount > 0）时，
//     得分映射为 cov * (partialTimingFloor + (1 - partialTimingFloor) * qOE)，范围严格在 [cov*0.20, cov*1.00]；
//   - 当仅部分覆盖（samples < reqCount）时，由于聚合上报允许失败请求计入耗时且无法验证缺失样本是否被选择性剔除，
//     得分严格按 cov * partialTimingFloor 计算（与剩余观测均值无关，仅随覆盖率单调递增）。
//
// 由此：
//  1. 从全覆盖删掉任意慢样本（哪怕 10^9 ms，包括将包含失败耗时的样本删至 succCount）：得分从 >= fullCov*0.20 严格跌至 partialCov*0.20 < fullCov*0.20；
//  2. 从部分覆盖再删掉任意慢样本：cov 减小，得分严格下降；
//  3. 真实混合流式（部分 TTFT + 全量 E2E）与纯非流式（零 TTFT + 全量 E2E）均获得公平、严格高于剥离遥测的正收益。
func channelSpeedContribution(samples, reqCount int64, cov, qOE float64) float64 {
	if samples <= 0 || cov <= 0 {
		return 0
	}
	if reqCount > 0 && samples >= reqCount {
		return cov * (partialTimingFloor + (1.0-partialTimingFloor)*qOE)
	}
	return cov * partialTimingFloor
}

func peerConfidence(peerW float64) float64 {
	if peerW <= 0 {
		return speedNoPeerConfidence
	}
	return speedNoPeerConfidence + (1.0-speedNoPeerConfidence)*(peerW/(peerW+speedPeerPriorWeight))
}

func singleRowSpeedScore(obsMean, expMean, samples, peerConf float64) (float64, bool) {
	if samples <= 0 || expMean <= 0 || obsMean <= 0 || math.IsNaN(obsMean) || math.IsInf(obsMean, 0) {
		return 0, false
	}
	ratio := obsMean / expMean
	if math.IsNaN(ratio) || ratio < 0 {
		return 0, false
	}
	if math.IsInf(ratio, 1) {
		return 0, true
	}
	sampleConf := samples / (samples + speedSeatPriorSamples)
	w := sampleConf * clampFloat(peerConf, speedNoPeerConfidence, 1.0)
	oe := w*ratio + (1.0 - w)
	return 1.0 / (1.0 + oe), true
}

func expectedCacheRate(avgInput, outToIn float64) float64 {
	if avgInput <= 0 {
		return 0
	}
	if outToIn < 0 {
		outToIn = 0
	}
	return cacheExpectationMaxRate * (avgInput / (avgInput + cacheExpectationHalfInp)) / (1.0 + cacheExpectationOutSlope*outToIn)
}

func computeUsageFrontierTop2(count int, top1, top2 float64, kind string) float64 {
	floor := usageFloorForPeriod(kind)
	if count <= 0 {
		return floor
	}
	if count == 1 {
		return math.Max(floor, top1)
	}
	winsorized := math.Min(top1, usageLeaderWinsorRatio*top2)
	return math.Max(floor, winsorized)
}

func usageFloorForPeriod(kind string) float64 {
	switch kind {
	case periods.Week:
		return usageFloorWeek
	case periods.Month:
		return usageFloorMonth
	case periods.Year, periods.All:
		return usageFloorLong
	default:
		return usageFloorDay
	}
}

func lookupScoringMeta(registry *models.Registry, modelID int64) models.ScoringMeta {
	if registry == nil || modelID <= 0 {
		return models.DefaultScoringMeta()
	}
	meta, _ := registry.ScoringMeta(modelID)
	return meta
}

func safeScale(value, factor float64) float64 {
	if value <= 0 || factor <= 0 {
		return 0
	}
	if value > math.MaxFloat64/factor {
		return math.MaxFloat64
	}
	return value * factor
}

func clampInt64(v, lo, hi int64) int64 {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func subClampFloat(a, b float64) float64 {
	if math.IsNaN(a) || math.IsNaN(b) || a <= b {
		return 0
	}
	return a - b
}

func clampFloat(v, lo, hi float64) float64 {
	if math.IsNaN(v) {
		return lo
	}
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func roundHundredths(v float64) int64 {
	if math.IsNaN(v) || v <= 0 {
		return 0
	}
	if v >= float64(math.MaxInt64) {
		return math.MaxInt64
	}
	return int64(math.Floor(v + 0.5))
}
