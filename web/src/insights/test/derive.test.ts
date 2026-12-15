import { describe, expect, it } from 'vitest'
import type { ColumnarMetrics, MetricsSummary, ModelDetailResponse, ModelsResponse, OverviewResponse } from '../api'
import {
  computeAverageMs,
  computeBigIntDeltaPercent,
  computeCacheHitRate,
  computeCostDeltaPercent,
  computeNumberDeltaPercent,
  computePointsDelta,
  computeRatioPercent,
  computeSuccessRate,
  computeTokenBreakdown,
  deriveCacheSavingsSummary,
  deriveModelDetailData,
  deriveOverviewKpis,
  derivePeriodShare,
  deriveRankingRows,
  deriveTokenCompositionDonut,
  deriveTokenProfile,
  deriveTopModelsChartData,
  formatAdaptivePercent,
  formatDelta,
  formatDurationMs,
  formatPercent,
  formatSharePercent,
  formatSignedCurrency,
  sortRankingRows,
} from '../derive'

function makeColumnar(
  length: number,
  overrides: Partial<ColumnarMetrics> = {},
): ColumnarMetrics {
  const fill = (val: string | null = '0') => Array.from({ length }, () => val)
  return {
    total_tokens: fill('0'),
    input_tokens: fill('0'),
    output_tokens: fill('0'),
    cache_read_tokens: fill('0'),
    cache_write_tokens: fill('0'),
    reasoning_tokens: fill('0'),
    request_count: fill('0'),
    success_count: fill('0'),
    ttft_sum_ms: fill('0.000'),
    ttft_samples: fill('0'),
    latency_sum_ms: fill('0.000'),
    latency_samples: fill('0'),
    cost: fill('0.00'),
    ...overrides,
  }
}

function makeSummary(overrides: Partial<MetricsSummary> = {}): MetricsSummary {
  return {
    total_tokens: '0',
    input_tokens: '0',
    output_tokens: '0',
    cache_read_tokens: '0',
    cache_write_tokens: '0',
    reasoning_tokens: '0',
    request_count: '0',
    success_count: '0',
    ttft_sum_ms: '0.000',
    ttft_samples: '0',
    latency_sum_ms: '0.000',
    latency_samples: '0',
    ...overrides,
  }
}

function profileModel(model: string, current: Partial<MetricsSummary>): ModelsResponse['models'][number] {
  return { model, current: makeSummary(current), current_complete: null, previous: null, first_seen: null, cost: null, cache_savings: null }
}

describe('insights derive calculations', () => {
  it('computes success rate, cache hit rate, averages, and ratios with zero-denominator protection', () => {
    expect(computeSuccessRate('95', '100')).toBe(95)
    expect(computeSuccessRate('100', '100')).toBe(100)
    expect(computeSuccessRate('105', '100')).toBe(100)
    expect(computeSuccessRate('0', '0')).toBeNull()
    expect(computeSuccessRate(null, '10')).toBeNull()

    expect(computeCacheHitRate('600', '1000')).toBe(60)
    expect(computeCacheHitRate('0', '1000')).toBe(0)
    expect(computeCacheHitRate('10', '0')).toBeNull()
    expect(computeCacheHitRate(null, null)).toBeNull()

    expect(computeAverageMs('2500.000', '10')).toBe(250)
    expect(computeAverageMs('0.000', '0')).toBeNull()
    expect(computeAverageMs('100.000', '0')).toBeNull()
    expect(computeAverageMs(null, '5')).toBeNull()

    // 大于 2^53 的 BigInt 计数比值不丢精度。
    const hugeTotal = 900719925474099300n
    const halfHuge = 450359962737049650n
    expect(computeRatioPercent(halfHuge, hugeTotal)).toBe(50)
    expect(computeRatioPercent(10n, 0n)).toBeNull()
  })

  it('computes deltas and formats percent and delta labels', () => {
    expect(computeBigIntDeltaPercent(120n, 100n)).toBe(20)
    expect(computeBigIntDeltaPercent(75n, 100n)).toBe(-25)
    expect(computeBigIntDeltaPercent(100n, 0n)).toBeNull()
    expect(computeBigIntDeltaPercent(null, 100n)).toBeNull()

    expect(computeCostDeltaPercent('15.00', '10.00')).toBe(50)
    expect(computeCostDeltaPercent('10.00', '0.00')).toBeNull()
    expect(computeCostDeltaPercent(null, '10.00')).toBeNull()

    expect(computePointsDelta(99.5, 98.25)).toBe(1.25)
    expect(computePointsDelta(null, 98)).toBeNull()

    expect(formatPercent(99.456, 1)).toBe('99.5%')
    expect(formatPercent(null)).toBe('—')
    expect(formatSharePercent(null)).toBe('—')
    expect(formatSharePercent(Number.NaN)).toBe('—')
    expect(formatSharePercent(0)).toBe('0.0%')
    expect(formatSharePercent(0.004)).toBe('<0.1%')
    expect(formatSharePercent(0.05)).toBe('<0.1%')
    expect(formatSharePercent(0.099)).toBe('<0.1%')
    expect(formatSharePercent(0.1)).toBe('0.1%')
    // 浮点相加得到的 0.0999999… 按 0.1% 显示（例如 0.01% + 0.09%）。
    expect(formatSharePercent(0.01 + 0.09)).toBe('0.1%')
    expect(0.01 + 0.09).toBeLessThan(0.1)
    expect(formatSharePercent(12.34)).toBe('12.3%')
    expect(formatSharePercent(100)).toBe('100.0%')
    expect(formatDelta(12.34, '%')).toBe('+12.3%')
    expect(formatDelta(-4.56, '%')).toBe('-4.6%')
    expect(formatDelta(0, '%')).toBe('0.0%')
    expect(formatDelta(0.5, 'pp')).toBe('+0.50 pp')
    expect(formatDelta(null)).toBe('—')
  })

  it('formats insights durations with integer ms and fixed two-decimal seconds while preserving thresholds', () => {
    expect(formatDurationMs(null)).toBe('—')
    expect(formatDurationMs(Number.NaN)).toBe('—')
    expect(formatDurationMs(-1)).toBe('—')
    expect(formatDurationMs(0)).toBe('0 ms')
    expect(formatDurationMs(0.01)).toBe('<1 ms')
    expect(formatDurationMs(0.99)).toBe('<1 ms')
    expect(formatDurationMs(12)).toBe('12 ms')
    expect(formatDurationMs(12.5)).toBe('13 ms')
    expect(formatDurationMs(179.4)).toBe('179 ms')
    expect(formatDurationMs(999.49)).toBe('999 ms')
    expect(formatDurationMs(999.5)).toBe('1.00 s')
    expect(formatDurationMs(1000)).toBe('1.00 s')
    expect(formatDurationMs(1200)).toBe('1.20 s')
    expect(formatDurationMs(1390)).toBe('1.39 s')
    expect(formatDurationMs(2900)).toBe('2.90 s')
    expect(formatDurationMs(9999.99)).toBe('10.00 s')
    expect(formatDurationMs(12345)).toBe('12.35 s')
    expect(formatDurationMs(59994)).toBe('59.99 s')
    expect(formatDurationMs(59995)).toBe('1 m')
    expect(formatDurationMs(60000)).toBe('1 m')
    expect(formatDurationMs(61000)).toBe('1 m 01 s')
    expect(formatDurationMs(3661000)).toBe('1 h 01 m')
  })

  it('derives overview KPIs using yesterday vs prior day, 14-day complete sparkline, and today in-progress', () => {
    const starts = [
      '2026-11-29',
      '2026-11-30',
      '2026-12-01',
      '2026-12-02',
    ]
    const overview: OverviewResponse = {
      generated_at: '2026-12-02T12:00:00Z',
      today: '2026-12-02',
      data_since: '2026-11-30',
      cost_basis: 'current_catalog',
      starts,
      partial: [false, false, false, true],
      final: [true, true, false, false],
      days: {
        ...makeColumnar(4, {
          total_tokens: [null, '1000000', '1500000', '200000'],
          request_count: [null, '100', '120', '20'],
          success_count: [null, '98', '119', '20'],
          cost: [null, '10.00', '12.50', '1.80'],
        }),
        model_count: [null, '4', '5', '3'],
      },
    }

    const kpis = deriveOverviewKpis(overview)
    expect(kpis.hasAnyData).toBe(true)
    expect(kpis.yesterdayDate).toBe('2026-12-01')
    expect(kpis.dayBeforeDate).toBe('2026-11-30')
    expect(deriveOverviewKpis(null).dayBeforeDate).toBeNull()
    expect(kpis.todayDate).toBe('2026-12-02')
    expect(kpis.sparklineDates).toEqual(['2026-11-29', '2026-11-30', '2026-12-01'])

    expect(kpis.tokens.yesterdayRaw).toBe('1500000')
    expect(kpis.tokens.todayRaw).toBe('200000')
    expect(kpis.tokens.delta).toBe(50)
    expect(kpis.tokens.sparkline).toEqual([null, 1_000_000, 1_500_000])

    expect(kpis.requests.yesterdayRaw).toBe('120')
    expect(kpis.requests.delta).toBe(20)
    expect(kpis.models.yesterdayRaw).toBe('5')
    expect(kpis.models.delta).toBe(25)
    expect(kpis.successRate.yesterdayRaw).toBe('99.17')
    expect(kpis.successRate.todayRaw).toBe('100.00')
    expect(kpis.successRate.delta).toBe(1.17)
    expect(kpis.cost.yesterdayRaw).toBe('12.50')
    expect(kpis.cost.delta).toBe(25)
  })

  it('derives Top Models stacked data in value/percent and linear/log modes while keeping pre-data_since gaps', () => {
    const models: ModelsResponse = {
      generated_at: '2026-12-02T12:00:00Z',
      today: '2026-12-02',
      data_since: '2026-11-30',
      cost_basis: 'current_catalog',
      granularity: 'day',
      top: '10',
      rank_by: 'tokens',
      starts: ['2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02'],
      partial: [false, false, false, true],
      final: [true, true, false, false],
      total: makeColumnar(4, { total_tokens: [null, '1000', '2000', '500'] }),
      series: [
        { model: 'model-alpha', ...makeColumnar(4, { total_tokens: [null, '750', '1000', '500'] }) },
        { model: 'model-beta', ...makeColumnar(4, { total_tokens: [null, '250', '0', '0'] }) },
      ],
      other: makeColumnar(4, { total_tokens: [null, '0', '1000', '0'] }),
      models: [],
    }

    const linearVal = deriveTopModelsChartData(models, 'value', 'linear', 'Other')
    expect(linearVal.hasAnyData).toBe(true)
    expect(linearVal.series.map((s) => s.label)).toEqual(['model-alpha', 'model-beta', 'Other'])
    expect(linearVal.series[0].values).toEqual([null, 750, 1000, 500])
    expect(linearVal.series[1].values).toEqual([null, 250, 0, 0])
    expect(linearVal.series[2].values).toEqual([null, 0, 1000, 0])

    const logVal = deriveTopModelsChartData(models, 'value', 'log', 'Other')
    // 对数模式下 0 值转为 null，避免 log10(0) 与底部零高度柱。
    expect(logVal.series[1].values).toEqual([null, 250, null, null])
    expect(logVal.series[2].values).toEqual([null, null, 1000, null])

    const pctLinear = deriveTopModelsChartData(models, 'percent', 'linear', 'Other')
    expect(pctLinear.series[0].values).toEqual([null, 75, 50, 100])
    expect(pctLinear.series[1].values).toEqual([null, 25, 0, 0])
    expect(pctLinear.series[2].values).toEqual([null, 0, 50, 0])
  })

  it('uses displayed series + other sum as percent denominator for sub-cent rounded costs while preserving API raw totals', () => {
    const models: ModelsResponse = {
      generated_at: '2026-12-02T12:00:00Z',
      today: '2026-12-02',
      data_since: '2026-12-01',
      cost_basis: 'current_catalog',
      granularity: 'day',
      top: '10',
      rank_by: 'cost',
      starts: ['2026-12-01', '2026-12-02'],
      partial: [false, true],
      final: [true, false],
      // 接口分项与合计各自按分舍入：桶 0 两模型各 $0.01 而合计 $0.01；桶 1 含其他共 3 项各 $0.01 而合计 $0.02。
      total: makeColumnar(2, { cost: ['0.01', '0.02'] }),
      series: [
        { model: 'model-alpha', ...makeColumnar(2, { cost: ['0.01', '0.01'] }) },
        { model: 'model-beta', ...makeColumnar(2, { cost: ['0.01', '0.01'] }) },
      ],
      other: makeColumnar(2, { cost: ['0.00', '0.01'] }),
      models: [],
    }

    const pct = deriveTopModelsChartData(models, 'percent', 'linear', 'Other')
    expect(pct.series.map((s) => s.values.map((v) => (v === null ? null : Number(v.toFixed(2)))))).toEqual([
      [50, 33.33],
      [50, 33.33],
      [0, 33.33],
    ])
    // 桶 0 与桶 1 的百分比合计均不超过 100%，且 bucketTotalsRaw 仍保留接口原值。
    const bucket0Sum = pct.series.reduce((acc, s) => acc + (s.values[0] ?? 0), 0)
    const bucket1Sum = pct.series.reduce((acc, s) => acc + (s.values[1] ?? 0), 0)
    expect(bucket0Sum).toBeLessThanOrEqual(100)
    expect(bucket1Sum).toBeLessThanOrEqual(100)
    expect(pct.bucketTotalsRaw).toEqual(['0.01', '0.02'])
  })

  it('includes today in period share and rankings but compares only complete days', () => {
    const models: ModelsResponse = {
      generated_at: '2026-12-02T12:00:00Z',
      today: '2026-12-02',
      data_since: '2026-10-01',
      cost_basis: 'current_catalog',
      granularity: 'day',
      top: '2',
      rank_by: 'tokens',
      starts: ['2026-12-01', '2026-12-02'],
      partial: [false, true],
      final: [false, false],
      total: makeColumnar(2),
      series: [
        { model: 'model-alpha', ...makeColumnar(2) },
        { model: 'model-beta', ...makeColumnar(2) },
      ],
      other: makeColumnar(2),
      models: [
        {
          model: 'model-alpha',
          current: makeSummary({
            total_tokens: '6000',
            input_tokens: '4000',
            cache_read_tokens: '2000',
            request_count: '20',
            success_count: '19',
            ttft_sum_ms: '3000.000',
            ttft_samples: '10',
            latency_sum_ms: '12000.000',
            latency_samples: '10',
          }),
          current_complete: makeSummary({ total_tokens: '4500' }),
          previous: makeSummary({ total_tokens: '3000' }),
          first_seen: '2026-10-01',
          cost: '12.50',
          cache_savings: '1.00',
        },
        {
          model: 'model-beta',
          current: makeSummary({
            total_tokens: '3000',
            input_tokens: '0',
            request_count: '0',
            success_count: '0',
          }),
          current_complete: null,
          previous: null,
          first_seen: '2026-11-01',
          cost: null,
          cache_savings: null,
        },
        {
          model: 'model-gamma',
          current: makeSummary({
            total_tokens: '1000',
            input_tokens: '500',
            cache_read_tokens: '100',
            request_count: '10',
            success_count: '10',
            ttft_sum_ms: '1000.000',
            ttft_samples: '10',
            latency_sum_ms: '4000.000',
            latency_samples: '10',
          }),
          current_complete: makeSummary({ total_tokens: '1000' }),
          previous: makeSummary({ total_tokens: '2000' }),
          first_seen: '2026-10-15',
          cost: '2.50',
          cache_savings: null,
        },
      ],
    }

    const share = derivePeriodShare(models, 'Other')
    expect(share.hasAnyData).toBe(true)
    expect(share.totalRaw).toBe('10000')
    expect(share.slices.map((s) => [s.label, s.sharePercent])).toEqual([
      ['model-alpha', 60],
      ['model-beta', 30],
      ['Other', 10],
    ])

    const rows = deriveRankingRows(models, 'en')
    expect(rows).toHaveLength(3)
    const alpha = rows.find((r) => r.model === 'model-alpha')!
    const beta = rows.find((r) => r.model === 'model-beta')!
    expect(alpha.sharePercent).toBe(60)
    expect(alpha.deltaPercent).toBe(50)
    expect(alpha.successRate).toBe(95)
    expect(alpha.ttftMs).toBe(300)
    expect(alpha.latencyMs).toBe(1200)
    expect(alpha.cacheHitRate).toBe(50)
    expect(beta.deltaPercent).toBeNull()
    expect(beta.successRate).toBeNull()
    expect(beta.ttftMs).toBeNull()
    expect(beta.cacheHitRate).toBeNull()
    expect(beta.costCents).toBeNull()

    // 排序时缺失值始终排在末尾。
    expect(sortRankingRows(rows, 'ttftMs', 'asc').map((r) => r.model)).toEqual([
      'model-gamma',
      'model-alpha',
      'model-beta',
    ])
    expect(sortRankingRows(rows, 'cost', 'desc').map((r) => r.model)).toEqual([
      'model-alpha',
      'model-gamma',
      'model-beta',
    ])
    expect(sortRankingRows(rows, 'delta', 'asc').map((r) => r.model)).toEqual([
      'model-gamma',
      'model-alpha',
      'model-beta',
    ])
  })

  it('keeps tiny positive percent-mode segments above zero in linear and log scales', () => {
    const models: ModelsResponse = {
      generated_at: '2026-12-02T12:00:00Z',
      today: '2026-12-02',
      data_since: '2026-12-01',
      cost_basis: 'current_catalog',
      granularity: 'day',
      top: '10',
      rank_by: 'tokens',
      starts: ['2026-12-01'],
      partial: [false],
      final: [true],
      total: makeColumnar(1, { total_tokens: ['1000000'] }),
      series: [
        { model: 'model-alpha', ...makeColumnar(1, { total_tokens: ['999999'] }) },
        { model: 'model-beta', ...makeColumnar(1, { total_tokens: ['1'] }) },
      ],
      other: null,
      models: [],
    }

    const linear = deriveTopModelsChartData(models, 'percent', 'linear', 'Other')
    const tinyLinear = linear.series.find((s) => s.key === 'model-beta')!.values[0]
    expect(tinyLinear).not.toBeNull()
    expect(tinyLinear!).toBeGreaterThan(0)
    expect(formatSharePercent(tinyLinear)).toBe('<0.1%')

    const log = deriveTopModelsChartData(models, 'percent', 'log', 'Other')
    expect(log.series.find((s) => s.key === 'model-beta')!.values[0]).toBeCloseTo(0.0001, 10)
  })

  it('sorts share column by exact tokens even when long-tail shares round to 0.0%', () => {
    const models: ModelsResponse = {
      generated_at: '2026-12-02T00:00:00Z',
      today: '2026-12-02',
      data_since: '2026-11-01',
      granularity: 'day',
      top: '10',
      rank_by: 'tokens',
      cost_basis: 'current_catalog',
      starts: ['2026-12-01'],
      partial: [false],
      final: [false],
      total: makeColumnar(1),
      series: [],
      other: makeColumnar(1),
      models: [
        {
          model: 'model-giant',
          current: makeSummary({ total_tokens: '100000000000', request_count: '10000' }),
          current_complete: null,
          previous: null,
          first_seen: '2026-11-01',
          cost: null,
          cache_savings: null,
        },
        // 故意倒序插入 12 个长尾模型（1,000–12,000），它们的份额都小于 0.1%，一位小数时都会显示为 0.0%。
        ...Array.from({ length: 12 }, (_, idx) => {
          const rank = 12 - idx
          return {
            model: `model-tail-${String(rank).padStart(2, '0')}`,
            current: makeSummary({ total_tokens: String(rank * 1000), request_count: '1' }),
            current_complete: null,
            previous: null,
            first_seen: '2026-11-01',
            cost: null,
            cache_savings: null,
          }
        }),
      ],
    }

    const rows = deriveRankingRows(models, 'en')
    const tailRows = rows.filter((r) => r.model !== 'model-giant')
    expect(tailRows).toHaveLength(12)
    expect(tailRows.every((r) => r.sharePercent !== null && r.sharePercent > 0 && r.sharePercent < 0.1)).toBe(true)
    expect(tailRows.every((r) => formatSharePercent(r.sharePercent) === '<0.1%')).toBe(true)

    const ascTop10 = sortRankingRows(rows, 'share', 'asc').slice(0, 10)
    expect(ascTop10.map((r) => r.model)).toEqual([
      'model-tail-01',
      'model-tail-02',
      'model-tail-03',
      'model-tail-04',
      'model-tail-05',
      'model-tail-06',
      'model-tail-07',
      'model-tail-08',
      'model-tail-09',
      'model-tail-10',
    ])

    const descOrder = sortRankingRows(rows, 'share', 'desc')
    expect(descOrder[0].model).toBe('model-giant')
    expect(descOrder[1].model).toBe('model-tail-12')
    expect(descOrder[descOrder.length - 1].model).toBe('model-tail-01')
  })

  it('computes 6-segment token composition with BigInt precision, no reasoning double-count, other segment, zero denominator and negative clamping', () => {
    const labels = {
      uncachedInput: 'Uncached Input',
      cacheRead: 'Cache Read',
      cacheWrite: 'Cache Write',
      nonReasoningOutput: 'Non-reasoning Output',
      reasoning: 'Reasoning',
      other: 'Other',
    }

    // 正常 6 段：input=600(未缓存300 + 缓存读200 + 缓存写100), output=300(非推理200 + 推理100), total=1000 -> other=100。
    const normal = computeTokenBreakdown({
      total_tokens: '1000',
      input_tokens: '600',
      output_tokens: '300',
      cache_read_tokens: '200',
      cache_write_tokens: '100',
      reasoning_tokens: '100',
    })!
    expect(normal.raw).toEqual({
      uncachedInput: 300n,
      cacheRead: 200n,
      cacheWrite: 100n,
      nonReasoningOutput: 200n,
      reasoning: 100n,
      other: 100n,
    })
    expect(normal.percents).toEqual({
      uncachedInput: 30,
      cacheRead: 20,
      cacheWrite: 10,
      nonReasoningOutput: 20,
      reasoning: 10,
      other: 10,
    })
    const pctSum = Object.values(normal.percents).reduce((a, b) => a + b, 0)
    expect(pctSum).toBe(100)

    // 分母为 0 或 null 返回 null。
    expect(computeTokenBreakdown({
      total_tokens: '0',
      input_tokens: '0',
      output_tokens: '0',
      cache_read_tokens: '0',
      cache_write_tokens: '0',
      reasoning_tokens: '0',
    })).toBeNull()
    expect(computeTokenBreakdown({
      total_tokens: null,
      input_tokens: null,
      output_tokens: null,
      cache_read_tokens: null,
      cache_write_tokens: null,
      reasoning_tokens: null,
    })).toBeNull()

    // 接口异常负数差值按 0 处理，且堆叠百分比合计不超过 100%。
    const anomalous = computeTokenBreakdown({
      total_tokens: '100',
      input_tokens: '80',
      output_tokens: '40',
      cache_read_tokens: '70',
      cache_write_tokens: '30',
      reasoning_tokens: '60',
    })!
    expect(anomalous.raw).toEqual({
      uncachedInput: 0n,
      cacheRead: 70n,
      cacheWrite: 30n,
      nonReasoningOutput: 0n,
      reasoning: 60n,
      other: 0n,
    })
    const anomalousSum = Object.values(anomalous.percents).reduce((a, b) => a + b, 0)
    expect(anomalousSum).toBeLessThanOrEqual(100.01)
    expect(anomalous.percents.cacheRead).toBe(43.75)
    expect(anomalous.percents.cacheWrite).toBe(18.75)
    expect(anomalous.percents.reasoning).toBe(37.5)

    // 超出 2^53 的 BigInt 计数不丢精度。
    const huge = computeTokenBreakdown({
      total_tokens: '100000000000000000',
      input_tokens: '60000000000000000',
      output_tokens: '40000000000000000',
      cache_read_tokens: '30000000000000000',
      cache_write_tokens: '10000000000000000',
      reasoning_tokens: '15000000000000000',
    })!
    expect(huge.raw.uncachedInput).toBe(20000000000000000n)
    expect(huge.raw.nonReasoningOutput).toBe(25000000000000000n)
    expect(huge.raw.other).toBe(0n)
    expect(huge.percents).toEqual({
      uncachedInput: 20,
      cacheRead: 30,
      cacheWrite: 10,
      nonReasoningOutput: 25,
      reasoning: 15,
      other: 0,
    })

    // 极小非零分段（如 100 万里仅 40 缓存写）保留未舍入百分比，不提前截断为 0。
    const tiny = computeTokenBreakdown({
      total_tokens: '1000000',
      input_tokens: '800000',
      output_tokens: '200000',
      cache_read_tokens: '200000',
      cache_write_tokens: '40',
      reasoning_tokens: '10',
    })!
    expect(tiny.raw.cacheWrite).toBe(40n)
    expect(tiny.raw.reasoning).toBe(10n)
    expect(tiny.percents.cacheWrite).toBeCloseTo(0.004, 6)
    expect(tiny.percents.reasoning).toBeCloseTo(0.001, 6)
    expect(tiny.percents.cacheWrite).toBeGreaterThan(0)
    expect(tiny.percents.reasoning).toBeGreaterThan(0)

    // deriveTokenCompositionDonut 仅保留非零分段（供模型详情弹窗使用）。
    const donut = deriveTokenCompositionDonut(
      makeSummary({
        total_tokens: '1000',
        input_tokens: '600',
        output_tokens: '400',
        cache_read_tokens: '250',
        cache_write_tokens: '0',
        reasoning_tokens: '100',
      }),
      labels,
    )
    expect(donut.hasAnyData).toBe(true)
    expect(donut.totalRaw).toBe('1000')
    expect(donut.slices.map((s) => [s.key, s.rawValue, s.sharePercent])).toEqual([
      ['uncachedInput', '350', 35],
      ['cacheRead', '250', 25],
      ['nonReasoningOutput', '300', 30],
      ['reasoning', '100', 10],
    ])
  })

  it('includes today in all four weekly profile values and the trend', () => {
    // 统计从本周开始。完整日共 1200 Tokens / 4 次请求，今天另有 3000 Tokens / 2 次请求。
    const profile = deriveTokenProfile({
      generated_at: '2026-12-13T12:00:00Z',
      today: '2026-12-13',
      data_since: '2026-12-09',
      cost_basis: 'current_catalog',
      granularity: 'week',
      top: '10',
      rank_by: 'tokens',
      starts: ['2026-11-30', '2026-12-07'],
      partial: [false, true],
      final: [true, false],
      total: makeColumnar(2, {
        total_tokens: [null, '4200'],
        input_tokens: [null, '3000'],
        output_tokens: [null, '1200'],
        cache_read_tokens: [null, '600'],
        reasoning_tokens: [null, '50'],
        request_count: [null, '6'],
      }),
      series: [],
      other: null,
      models: [
        profileModel('model-alpha', {
          total_tokens: '3900', input_tokens: '2800', output_tokens: '1100',
          cache_read_tokens: '400', reasoning_tokens: '30', request_count: '5',
        }),
        profileModel('model-beta', {
          total_tokens: '300', input_tokens: '200', output_tokens: '100',
          cache_read_tokens: '200', reasoning_tokens: '20', request_count: '1',
        }),
      ],
    })

    expect(profile.metrics.map((m) => m.periodFormatted)).toEqual(['20.0%', '700', '40.0%', '4.17%'])
    expect(profile.metrics.map((m) => m.bucketFormatted[1])).toEqual(['20.0%', '700', '40.0%', '4.17%'])
  })

  it('sums current model counts before dividing and keeps nulls and zero denominators as gaps', () => {
    const models: ModelsResponse = {
      generated_at: '2026-12-02T12:00:00Z',
      today: '2026-12-02',
      data_since: '2026-11-30',
      cost_basis: 'current_catalog',
      granularity: 'day',
      top: '10',
      rank_by: 'tokens',
      starts: ['2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02'],
      partial: [false, false, false, false, true],
      final: [true, true, true, false, false],
      total: makeColumnar(5, {
        // 桶 0：null；桶 1：分母全为 0；桶 2/3：权重悬殊的完整日；桶 4：今日进行中（计入本期值）。
        total_tokens: [null, '0', '1000', '10000', '500000'],
        input_tokens: [null, '0', '600', '9400', '400000'],
        output_tokens: [null, '0', '400', '600', '100000'],
        cache_read_tokens: [null, '0', '300', '9400', '0'],
        reasoning_tokens: [null, '0', '200', '100', '100000'],
        request_count: [null, '0', '10', '30', '1'],
      }),
      series: [],
      other: null,
      models: [profileModel('model-alpha', {
        total_tokens: '511000', input_tokens: '410000', output_tokens: '101000',
        cache_read_tokens: '9700', reasoning_tokens: '100300', request_count: '41',
      })],
    }

    const profile = deriveTokenProfile(models)
    expect(profile.hasAnyData).toBe(true)
    expect(profile.starts).toEqual(models.starts)
    expect(profile.partial).toEqual(models.partial)
    expect(profile.metrics.map((m) => m.key)).toEqual([
      'cacheHitRate',
      'avgTokensPerRequest',
      'outputInputRatio',
      'reasoningOutputRatio',
    ])

    const byKey = new Map(profile.metrics.map((m) => [m.key, m]))

    // 1. 缓存命中率：先求和再相除，包含今天的 400000 输入。
    const cacheHit = byKey.get('cacheHitRate')!
    expect(cacheHit.values).toEqual([null, null, 50, 100, 0])
    expect(cacheHit.periodValue).toBeCloseTo(9700 / 410000 * 100, 4)
    expect(cacheHit.periodFormatted).toBe('2.37%')

    // 2. 平均每次请求 Tokens。
    const avgTokens = byKey.get('avgTokensPerRequest')!
    expect(avgTokens.values[0]).toBeNull()
    expect(avgTokens.values[1]).toBeNull()
    expect(avgTokens.values[2]).toBe(100)
    expect(avgTokens.values[3]).toBeCloseTo(333.33, 2)
    expect(avgTokens.values[4]).toBe(500000)
    expect(avgTokens.bucketFormatted[4]).toBe('500.00 K')
    expect(avgTokens.periodValue).toBeCloseTo(511000 / 41, 2)
    expect(avgTokens.periodFormatted).toBe('12.46 K')

    // 3. 输出 / 输入。
    const outIn = byKey.get('outputInputRatio')!
    expect(outIn.values[0]).toBeNull()
    expect(outIn.values[1]).toBeNull()
    expect(outIn.values[2]).toBeCloseTo(66.666667, 4)
    expect(outIn.values[3]).toBeCloseTo(6.382979, 4)
    expect(outIn.values[4]).toBe(25)
    expect(outIn.periodValue).toBeCloseTo(101000 / 410000 * 100, 4)
    expect(outIn.periodFormatted).toBe('24.6%')

    // 4. 推理占输出。
    const reasoningOut = byKey.get('reasoningOutputRatio')!
    expect(reasoningOut.values[0]).toBeNull()
    expect(reasoningOut.values[1]).toBeNull()
    expect(reasoningOut.values[2]).toBe(50)
    expect(reasoningOut.values[3]).toBeCloseTo(16.666667, 4)
    expect(reasoningOut.values[4]).toBe(100)
    expect(reasoningOut.periodValue).toBeCloseTo(100300 / 101000 * 100, 4)
    expect(reasoningOut.periodFormatted).toBe('99.3%')

    // 大整数 BigInt 求和与极小比例（~0.67%）、周桶、以及分母为 0 显示「—」验证。
    const weekModels: ModelsResponse = {
      ...models,
      data_since: '2026-11-23',
      granularity: 'week',
      models: [profileModel('model-alpha', {
        total_tokens: '1290000000100000', input_tokens: '1281300000090000', output_tokens: '8700000000000',
        cache_read_tokens: '1180000000000000', reasoning_tokens: '3500000000000', request_count: '10000000000',
      })],
      starts: ['2026-11-16', '2026-11-23', '2026-11-30'],
      partial: [false, false, true],
      final: [true, false, false],
      total: makeColumnar(3, {
        total_tokens: [null, '1290000000000000', '100000'],
        input_tokens: [null, '1281300000000000', '90000'],
        output_tokens: [null, '8700000000000', '0'],
        cache_read_tokens: [null, '1180000000000000', '0'],
        reasoning_tokens: [null, '3500000000000', '0'],
        request_count: [null, '10000000000', '0'],
      }),
    }
    const weekProfile = deriveTokenProfile(weekModels)
    const weekByKey = new Map(weekProfile.metrics.map((m) => [m.key, m]))
    expect(weekProfile.starts).toEqual(['2026-11-16', '2026-11-23', '2026-11-30'])
    expect(weekByKey.get('avgTokensPerRequest')!.periodFormatted).toBe('129.00 K')
    expect(weekByKey.get('avgTokensPerRequest')!.values).toEqual([null, 129000, null])
    expect(weekByKey.get('outputInputRatio')!.periodFormatted).toBe('0.68%')
    expect(weekByKey.get('reasoningOutputRatio')!.values).toEqual([null, 40.229885, null])
    expect(weekByKey.get('reasoningOutputRatio')!.periodFormatted).toBe('40.2%')

    // 只有今天有数据时，本期数值与进行中桶一致。
    const onlyPartial: ModelsResponse = {
      ...models,
      models: [profileModel('model-alpha', {
        total_tokens: '5000', input_tokens: '4000', cache_read_tokens: '2000', request_count: '5',
      })],
      starts: ['2026-12-01', '2026-12-02'],
      partial: [false, true],
      final: [false, false],
      total: makeColumnar(2, {
        total_tokens: ['0', '5000'],
        input_tokens: ['0', '4000'],
        output_tokens: ['0', '0'],
        cache_read_tokens: ['0', '2000'],
        reasoning_tokens: ['0', '0'],
        request_count: ['0', '5'],
      }),
    }
    const partialProfile = deriveTokenProfile(onlyPartial)
    expect(partialProfile.hasAnyData).toBe(true)
    expect(partialProfile.metrics.map((m) => m.periodFormatted)).toEqual(['50.0%', '1.00 K', '0.0%', '—'])
    expect(partialProfile.metrics[0].values).toEqual([null, 50])
    expect(partialProfile.metrics[1].values).toEqual([null, 1000])
    expect(partialProfile.metrics[2].values).toEqual([null, 0])
    expect(partialProfile.metrics[3].values).toEqual([null, null])

    expect(formatAdaptivePercent(null)).toBe('—')
    expect(formatAdaptivePercent(0)).toBe('0.0%')
    expect(formatAdaptivePercent(0.004)).toBe('0.004%')
    expect(formatAdaptivePercent(0.674)).toBe('0.67%')
    expect(formatAdaptivePercent(40.29)).toBe('40.3%')
    expect(formatAdaptivePercent(125.4)).toBe('125.4%')
  })

  it('matches avgTokensPerRequest hover raw value to unformatted card values below 1000 and expands abbreviated counts', () => {
    const makeSingleDay = (totalTokens: string, requestCount: string): ModelsResponse => ({
      generated_at: '2026-12-02T12:00:00Z',
      today: '2026-12-02',
      data_since: '2026-12-01',
      cost_basis: 'current_catalog',
      granularity: 'day',
      top: '10',
      rank_by: 'tokens',
      starts: ['2026-12-01'],
      partial: [false],
      final: [false],
      total: makeColumnar(1, {
        total_tokens: [totalTokens],
        request_count: [requestCount],
      }),
      series: [],
      other: null,
      models: [profileModel('model-alpha', { total_tokens: totalTokens, request_count: requestCount })],
    })

    const getAvg = (totalTokens: string, requestCount: string) =>
      deriveTokenProfile(makeSingleDay(totalTokens, requestCount)).metrics.find(
        (m) => m.key === 'avgTokensPerRequest',
      )!

    // 9 Tokens / 2 次请求：卡片和悬停均为 4.5（不再把悬停四舍五入成 5）。
    const fractional = getAvg('9', '2')
    expect(fractional.periodFormatted).toBe('4.5')
    expect(fractional.periodExactRaw).toBe('4.5')

    // 524（小于 1000 未缩写）：卡片和悬停均为 524。
    const smallInt = getAvg('524', '1')
    expect(smallInt.periodFormatted).toBe('524')
    expect(smallInt.periodExactRaw).toBe('524')

    // 129,258（大数缩写）：卡片显示 129.26 K，悬停原始值保留精确整数 129258。
    const large = getAvg('129258', '1')
    expect(large.periodFormatted).toBe('129.26 K')
    expect(large.periodExactRaw).toBe('129258')
  })

  function makeSavingsModels(): ModelsResponse {
    return {
      generated_at: '2026-12-02T12:00:00Z',
      today: '2026-12-02',
      data_since: '2026-11-30',
      cost_basis: 'current_catalog',
      granularity: 'day',
      top: '10',
      rank_by: 'tokens',
      starts: ['2026-12-01'],
      partial: [false],
      final: [false],
      total: makeColumnar(1),
      series: [],
      other: null,
      models: [
        {
          model: 'model-alpha',
          current: makeSummary({ total_tokens: '1200', input_tokens: '1000', output_tokens: '200', cache_read_tokens: '500', cache_write_tokens: '250' }),
          current_complete: null,
          previous: null,
          first_seen: '2026-11-30',
          cost: '10.00',
          cache_savings: '0.004',
        },
        {
          model: 'model-beta',
          current: makeSummary({ total_tokens: '1200', input_tokens: '1000', output_tokens: '200', cache_read_tokens: '250' }),
          current_complete: null,
          previous: null,
          first_seen: '2026-11-30',
          cost: '5.00',
          cache_savings: '0.004',
        },
        {
          model: 'model-gamma',
          current: makeSummary({ total_tokens: '2300', input_tokens: '2000', output_tokens: '300', cache_read_tokens: '250' }),
          current_complete: null,
          previous: null,
          first_seen: '2026-11-30',
          cost: '2.00',
          cache_savings: '0.004',
        },
        {
          model: 'model-delta',
          current: makeSummary({ total_tokens: '1300', input_tokens: '1000', output_tokens: '300', cache_read_tokens: '200' }),
          current_complete: null,
          previous: null,
          first_seen: '2026-11-30',
          cost: '1.00',
          cache_savings: null,
        },
      ],
    }
  }

  it('uses all current models for cache read share, independently of prices and cache writes', () => {
    const fixture = makeSavingsModels()
    const [alpha, beta, gamma, delta] = fixture.models
    const summary = deriveCacheSavingsSummary({
      ...fixture,
      models: [
        { ...alpha, cost: '1.00', cache_savings: '35.00' },
        { ...beta, cost: '12.00', cache_savings: '-5.00' },
        { ...gamma, cost: '7.00', cache_savings: '0.00' },
        { ...delta, cost: null, cache_savings: null },
      ],
    })
    expect(summary.formatted).toBe('$30.00')
    // 1,200 / 6,000，总量含输出；不能用输入量 5,000 作分母，也不把写入量 250 计为读取。
    expect(summary.usage).toEqual({ cacheReadTokens: '1200', totalTokens: '6000', readSharePercent: 20 })
    expect(summary.missingCount).toBe(1)
    expect(summary.topSavers.map((item) => item.model)).toEqual(['model-alpha'])

    const negative = deriveCacheSavingsSummary({ ...fixture, models: [{ ...alpha, cache_savings: '-1.00' }] })
    expect(negative.totalRaw).toBeNull()
    expect(negative.usage?.cacheReadTokens).toBe('500')
  })

  it('preserves exact token counts above 2^53 and distinguishes zero reads from no tokens', () => {
    const fixture = makeSavingsModels()
    const huge = deriveCacheSavingsSummary({
      ...fixture,
      models: [
        profileModel('large', { total_tokens: '18014398509481984', input_tokens: '9007199254740992', cache_read_tokens: '9007199254740992' }),
        profileModel('small', { total_tokens: '2', input_tokens: '1', cache_read_tokens: '1' }),
      ],
    })
    expect(huge.usage).toEqual({
      cacheReadTokens: '9007199254740993', totalTokens: '18014398509481986', readSharePercent: 50,
    })
    const writes = profileModel('writes', { total_tokens: '120', input_tokens: '120', cache_write_tokens: '120' })
    expect(deriveCacheSavingsSummary({ ...fixture, models: [writes] }).usage).toEqual({
      cacheReadTokens: '0', totalTokens: '120', readSharePercent: 0,
    })
    expect(deriveCacheSavingsSummary({ ...fixture, models: [profileModel('none', {})] }).usage).toBeNull()
  })

  it('aggregates cache savings without intermediate rounding, tracks missing cache pricing, and renders dash when none are priced', () => {
    const baseModels = makeSavingsModels()
    // 0.004 + 0.004 + 0.004 = 0.012 -> 未舍入累加后格式化为 $0.01（若先各自舍入则会误得 $0.00）。
    const unrounded = deriveCacheSavingsSummary(baseModels)
    expect(unrounded.hasModels).toBe(true)
    expect(unrounded.totalRaw).toBe('0.012')
    expect(unrounded.formatted).toBe('$0.01')
    expect(unrounded.pricedCount).toBe(3)
    expect(unrounded.missingCount).toBe(1)

    // 排序且只取前 5 个，排除 null 与 0.00，百分比分母为全部可算节省模型之和（美分 BigInt），颜色与 ②④ 一致。
    const rankedModels: ModelsResponse = {
      ...baseModels,
      series: [
        { model: 'model-rank1', ...makeColumnar(1) },
        { model: 'model-rank2', ...makeColumnar(1) },
        { model: 'model-rank3', ...makeColumnar(1) },
      ],
      models: [
        { model: 'model-zero', current: makeSummary(), current_complete: null, previous: null, first_seen: '2026-11-30', cost: '1.00', cache_savings: '0.00' },
        { model: 'model-null', current: makeSummary(), current_complete: null, previous: null, first_seen: '2026-11-30', cost: '1.00', cache_savings: null },
        { model: 'model-sixth', current: makeSummary(), current_complete: null, previous: null, first_seen: '2026-11-30', cost: '2.00', cache_savings: '5.00' },
        { model: 'model-rank2', current: makeSummary(), current_complete: null, previous: null, first_seen: '2026-11-30', cost: '50.00', cache_savings: '80.00' },
        { model: 'model-fifth', current: makeSummary(), current_complete: null, previous: null, first_seen: '2026-11-30', cost: '10.00', cache_savings: '10.00' },
        { model: 'model-rank1', current: makeSummary(), current_complete: null, previous: null, first_seen: '2026-11-30', cost: '100.00', cache_savings: '50.00' },
        { model: 'model-fourth', current: makeSummary(), current_complete: null, previous: null, first_seen: '2026-11-30', cost: '15.00', cache_savings: '15.00' },
        { model: 'model-rank3', current: makeSummary(), current_complete: null, previous: null, first_seen: '2026-11-30', cost: '40.00', cache_savings: '40.00' },
      ],
    }
    const topFive = deriveCacheSavingsSummary(rankedModels)
    // 全部可算节省合计：80 + 50 + 40 + 15 + 10 + 5 + 0 = 200.00（不含 null，但分母包含排第 6 的 5.00）。
    expect(topFive.totalRaw).toBe('200.00')
    expect(topFive.formatted).toBe('$200.00')
    expect(topFive.missingCount).toBe(1)
    expect(topFive.topSavers).toHaveLength(5)
    expect(topFive.topSavers.map((item) => [item.model, item.formatted, item.sharePercent])).toEqual([
      ['model-rank2', '$80.00', 40],
      ['model-rank1', '$50.00', 25],
      ['model-rank3', '$40.00', 20],
      ['model-fourth', '$15.00', 7.5],
      ['model-fifth', '$10.00', 5],
    ])
    // 颜色复用 ②④ 调色规则：前 N 按排名色，非 series 模型用灰色。
    expect(topFive.topSavers[0].color).toBe('#f05228')
    expect(topFive.topSavers[1].color).toBe('#7c3aed')
    expect(topFive.topSavers[2].color).toBe('#06b6d4')
    expect(topFive.topSavers[3].color).toBe('#94a3b8')
    expect(topFive.topSavers[4].color).toBe('#94a3b8')

    // 不足 5 个时按实际正向模型数量返回。
    const fewerThanFive = deriveCacheSavingsSummary({
      ...rankedModels,
      models: [
        rankedModels.models[0], // 0.00
        rankedModels.models[1], // null
        rankedModels.models[5], // 50.00
        rankedModels.models[7], // 40.00
      ],
    })
    expect(fewerThanFive.topSavers.map((item) => [item.model, Number(item.sharePercent.toFixed(2))])).toEqual([
      ['model-rank1', 55.56],
      ['model-rank3', 44.44],
    ])

    // 节省高度集中时，极小的正向占比保留未舍入值，展示为 <0.1% 而不是 0.0%。
    const concentrated = deriveCacheSavingsSummary({
      ...rankedModels,
      models: [
        { ...rankedModels.models[5], cache_savings: '9999.99' },
        { ...rankedModels.models[7], cache_savings: '0.01' },
      ],
    })
    const tinySaver = concentrated.topSavers.find((item) => item.model === 'model-rank3')!
    expect(tinySaver.sharePercent).toBeGreaterThan(0)
    expect(formatSharePercent(tinySaver.sharePercent)).toBe('<0.1%')

    // 全部可计价模型节省为 0 时走空态（显示「—」，不展示列表）。
    const allZero = deriveCacheSavingsSummary({
      ...baseModels,
      models: baseModels.models.slice(0, 2).map((item) => ({ ...item, cache_savings: '0.00' })),
    })
    expect(allZero.totalRaw).toBeNull()
    expect(allZero.formatted).toBe('—')
    expect(allZero.topSavers).toEqual([])
    expect(allZero.usage?.readSharePercent).toBe(31.25)

    // 全部缺少缓存价格时显示「—」，同时保留缺价计数且列表为空。
    const allMissing = deriveCacheSavingsSummary({
      ...baseModels,
      models: baseModels.models.slice(0, 2).map((item) => ({ ...item, cache_savings: null })),
    })
    expect(allMissing.hasModels).toBe(true)
    expect(allMissing.totalRaw).toBeNull()
    expect(allMissing.formatted).toBe('—')
    expect(allMissing.pricedCount).toBe(0)
    expect(allMissing.missingCount).toBe(2)
    expect(allMissing.topSavers).toEqual([])
    expect(allMissing.usage).toEqual(allZero.usage)

    // 空模型列表时显示「—」。
    const empty = deriveCacheSavingsSummary({ ...baseModels, models: [] })
    expect(empty.hasModels).toBe(false)
    expect(empty.formatted).toBe('—')
    expect(empty.missingCount).toBe(0)
    expect(empty.topSavers).toEqual([])
    expect(empty.usage).toBeNull()

    // 大数 BigInt 与负值格式化验证。
    const huge = deriveCacheSavingsSummary({
      ...baseModels,
      models: [
        { ...baseModels.models[0], cache_savings: '999999999.99' },
        { ...baseModels.models[1], cache_savings: '0.01' },
      ],
    })
    expect(huge.totalRaw).toBe('1000000000.00')
    expect(huge.formatted).toBe('$1,000,000,000.00')
    expect(huge.topSavers[0].formatted).toBe('$999,999,999.99')
    expect(formatSharePercent(huge.topSavers[0].sharePercent)).toBe('100.0%')
    expect(formatSharePercent(huge.topSavers[1].sharePercent)).toBe('<0.1%')

    expect(formatSignedCurrency('-1234567.89')).toBe('-$1,234,567.89')
    expect(formatSignedCurrency('-0.15')).toBe('-$0.15')
    expect(formatSignedCurrency('-0.001')).toBe('$0.00')
  })

  it('derives model detail KPIs with previous PoP deltas, bucketed charts, and 6-segment token donut', () => {
    const labels = {
      uncachedInput: 'Uncached Input',
      cacheRead: 'Cache Read',
      cacheWrite: 'Cache Write',
      nonReasoningOutput: 'Non-reasoning Output',
      reasoning: 'Reasoning',
      other: 'Other',
    }

    expect(computeNumberDeltaPercent(180, 200)).toBe(-10)
    expect(computeNumberDeltaPercent(250, 200)).toBe(25)
    expect(computeNumberDeltaPercent(100, 0)).toBeNull()
    expect(computeNumberDeltaPercent(null, 100)).toBeNull()

    const detail: ModelDetailResponse = {
      generated_at: '2026-12-02T12:00:00Z',
      today: '2026-12-02',
      data_since: '2026-11-30',
      cost_basis: 'current_catalog',
      model: 'model-alpha',
      granularity: 'day',
      starts: ['2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02'],
      partial: [false, false, false, true],
      final: [true, true, false, false],
      buckets: makeColumnar(4, {
        total_tokens: [null, '4000', '6000', '1000'],
        request_count: [null, '10', '10', '2'],
        success_count: [null, '9', '10', '2'],
        ttft_sum_ms: [null, '2000.000', '1600.000', '400.000'],
        ttft_samples: [null, '10', '10', '2'],
        latency_sum_ms: [null, '10000.000', '8000.000', '2000.000'],
        latency_samples: [null, '10', '10', '2'],
      }),
      current: makeSummary({
        total_tokens: '11000',
        input_tokens: '6600',
        output_tokens: '3850',
        cache_read_tokens: '2750',
        cache_write_tokens: '550',
        reasoning_tokens: '1100',
        request_count: '22',
        success_count: '21',
        ttft_sum_ms: '4000.000',
        ttft_samples: '22',
        latency_sum_ms: '20000.000',
        latency_samples: '22',
      }),
      current_complete: makeSummary({
        total_tokens: '10000',
        input_tokens: '6000',
        output_tokens: '3500',
        cache_read_tokens: '2500',
        cache_write_tokens: '500',
        reasoning_tokens: '1000',
        request_count: '20',
        success_count: '19',
        ttft_sum_ms: '3600.000',
        ttft_samples: '20',
        latency_sum_ms: '18000.000',
        latency_samples: '20',
      }),
      previous: makeSummary({
        total_tokens: '5000',
        request_count: '10',
        success_count: '9',
        ttft_sum_ms: '2000.000',
        ttft_samples: '10',
        latency_sum_ms: '12000.000',
        latency_samples: '10',
      }),
      first_seen: '2026-11-30',
      cost: '15.25',
      cache_savings: '2.10',
    }

    const derived = deriveModelDetailData(detail, labels)!
    expect(derived.hasPrevious).toBe(true)
    expect(derived.kpis.map((item) => item.id)).toEqual(['tokens', 'cost', 'requests', 'successRate', 'ttft', 'latency'])
    const byId = new Map(derived.kpis.map((item) => [item.id, item]))
    // 展示值包含今天，五项环比均只比较完整日。
    expect(byId.get('tokens')).toMatchObject({ formatted: '11.00 K', delta: 100, deltaUnit: '%' })
    expect(byId.get('requests')).toMatchObject({ formatted: '22', delta: 100, deltaUnit: '%' })
    expect(byId.get('successRate')).toMatchObject({ formatted: '95.45%', delta: 5, deltaUnit: 'pp' })
    expect(byId.get('ttft')).toMatchObject({ formatted: '182 ms', delta: -10, deltaUnit: '%', lowerIsBetter: true })
    expect(byId.get('latency')).toMatchObject({ formatted: '909 ms', delta: -25, deltaUnit: '%', lowerIsBetter: true })
    expect(byId.get('cost')).toMatchObject({ formatted: '$15.25', delta: null })

    expect(derived.tokensChart.values).toEqual([null, 4000, 6000, 1000])
    expect(derived.latencyChart.ttftValues).toEqual([null, 200, 160, 200])
    expect(derived.latencyChart.latencyValues).toEqual([null, 1000, 800, 1000])
    expect(derived.successRateChart.values).toEqual([null, 90, 100, 100])

    // 环形图口径与 ⑥ 完全一致（含推理不重复计入非推理输出，含 other=550）。
    expect(derived.compositionDonut.slices.map((s) => [s.key, s.rawValue, s.sharePercent])).toEqual([
      ['uncachedInput', '3300', 30],
      ['cacheRead', '2750', 25],
      ['cacheWrite', '550', 5],
      ['nonReasoningOutput', '2750', 25],
      ['reasoning', '1100', 10],
      ['other', '550', 5],
    ])

    // previous 为 null 时（如 week 粒度），所有 KPI 不显示环比。
    const weekDerived = deriveModelDetailData({ ...detail, granularity: 'week', current_complete: null, previous: null }, labels)!
    expect(weekDerived.hasPrevious).toBe(false)
    expect(weekDerived.kpis.every((k) => k.delta === null)).toBe(true)
  })
})
