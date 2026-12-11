import { describe, expect, it } from 'vitest'
import type { ColumnarMetrics, MetricsSummary, ModelsResponse, OverviewResponse } from '../api'
import {
  computeAverageMs,
  computeBigIntDeltaPercent,
  computeCacheHitRate,
  computeCostDeltaPercent,
  computePointsDelta,
  computeRatioPercent,
  computeSuccessRate,
  deriveOverviewKpis,
  derivePeriodShare,
  deriveRankingRows,
  deriveTopModelsChartData,
  formatDelta,
  formatDurationMs,
  formatPercent,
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
    expect(pct.series.map((s) => s.values)).toEqual([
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

  it('derives complete-day Period Share and sortable Ranking Rows', () => {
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
    expect(alpha.deltaPercent).toBe(100)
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

  it('excludes models with zero current-period usage from ranking rows regardless of previous data', () => {
    const models: ModelsResponse = {
      generated_at: '2026-12-02T12:00:00Z',
      today: '2026-12-02',
      data_since: '2026-10-01',
      cost_basis: 'current_catalog',
      granularity: 'day',
      top: '10',
      rank_by: 'tokens',
      starts: ['2026-12-01', '2026-12-02'],
      partial: [false, true],
      final: [false, false],
      total: makeColumnar(2),
      series: [{ model: 'model-active', ...makeColumnar(2) }],
      other: null,
      models: [
        {
          model: 'model-active',
          current: makeSummary({ total_tokens: '800', request_count: '10', success_count: '10' }),
          previous: makeSummary({ total_tokens: '400', request_count: '5' }),
          first_seen: '2026-10-01',
          cost: '1.00',
          cache_savings: null,
        },
        {
          // 本期无用量但上期有用量（previous !== null）：同样必须跳过，不再展示环比 -100% 的空行。
          model: 'model-retired',
          current: makeSummary({ total_tokens: '0', request_count: '0' }),
          previous: makeSummary({ total_tokens: '500', request_count: '8' }),
          first_seen: '2026-10-01',
          cost: '0.00',
          cache_savings: null,
        },
        {
          // 本期无用量且 previous === null：跳过。
          model: 'model-empty',
          current: makeSummary({ total_tokens: '0', request_count: '0' }),
          previous: null,
          first_seen: '2026-11-01',
          cost: null,
          cache_savings: null,
        },
        {
          // 本期 Tokens 为 0 但请求数 > 0：按本期有用量保留。
          model: 'model-requests-only',
          current: makeSummary({ total_tokens: '0', request_count: '3', success_count: '0' }),
          previous: makeSummary({ total_tokens: '200', request_count: '2' }),
          first_seen: '2026-10-15',
          cost: null,
          cache_savings: null,
        },
        {
          model: 'model-secondary',
          current: makeSummary({ total_tokens: '200', request_count: '0' }),
          previous: null,
          first_seen: '2026-11-15',
          cost: null,
          cache_savings: null,
        },
      ],
    }

    const rows = deriveRankingRows(models, 'en')
    expect(rows.map((r) => r.model)).toEqual(['model-active', 'model-requests-only', 'model-secondary'])
    // 份额分母仍为本期全站合计（800 + 0 + 200 = 1000）。
    expect(rows.find((r) => r.model === 'model-active')?.sharePercent).toBe(80)
    expect(rows.find((r) => r.model === 'model-secondary')?.sharePercent).toBe(20)
    expect(rows.find((r) => r.model === 'model-requests-only')?.sharePercent).toBe(0)
  })
})
