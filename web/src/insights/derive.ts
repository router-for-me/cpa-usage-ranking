import { formatCount, formatCurrency, formatDuration, parseCurrencyCents } from '../formatMetrics'
import type { Locale } from '../i18n'
import type {
  ColumnarMetrics,
  InsightsRankBy,
  MetricsSummary,
  ModelDetailResponse,
  ModelsResponse,
  OverviewResponse,
} from './api'
import {
  OTHER_MODEL_COLOR,
  TOKEN_PROFILE_COLORS,
  TOKEN_SEGMENT_COLORS,
  TOKEN_SEGMENT_ORDER,
  buildModelColorMap,
  type TokenProfileMetricKey,
  type TokenSegmentKey,
} from './palette'
import { classifyModelVendor, formatVendorLabel, type VendorMeta } from './vendors'

export type ValueMode = 'value' | 'percent'
export type ScaleMode = 'linear' | 'log'

export type RankingSortKey =
  | 'model'
  | 'vendor'
  | 'tokens'
  | 'share'
  | 'delta'
  | 'requests'
  | 'successRate'
  | 'ttftMs'
  | 'latencyMs'
  | 'cacheHitRate'
  | 'cost'

export type SortDirection = 'asc' | 'desc'

export interface KpiMetric {
  yesterdayRaw: string | null
  todayRaw: string | null
  delta: number | null
  deltaUnit: '%' | 'pp'
  sparkline: (number | null)[]
}

export interface OverviewKpis {
  yesterdayDate: string | null
  todayDate: string | null
  sparklineDates: string[]
  tokens: KpiMetric
  requests: KpiMetric
  models: KpiMetric
  successRate: KpiMetric
  cost: KpiMetric
  hasAnyData: boolean
}

export interface TopModelsSeriesItem {
  key: string
  label: string
  color: string
  isOther: boolean
  values: (number | null)[]
  rawValues: (string | null)[]
}

export interface TopModelsChartData {
  starts: string[]
  partial: boolean[]
  series: TopModelsSeriesItem[]
  bucketTotalsRaw: (string | null)[]
  bucketTotalsNumeric: (number | null)[]
  hasAnyData: boolean
}

export interface ShareSlice {
  key: string
  label: string
  color: string
  isOther: boolean
  rawValue: string
  numericValue: number
  sharePercent: number
}

export interface PeriodShareData {
  rankBy: InsightsRankBy
  totalRaw: string | null
  slices: ShareSlice[]
  hasAnyData: boolean
}

export interface ModelRankingRow {
  model: string
  vendor: VendorMeta
  vendorLabel: string
  rankColor: string | null
  tokensRaw: string
  tokensBigInt: bigint
  sharePercent: number | null
  deltaPercent: number | null
  requestsRaw: string
  requestsBigInt: bigint
  successRate: number | null
  ttftMs: number | null
  latencyMs: number | null
  cacheHitRate: number | null
  costRaw: string | null
  costCents: bigint | null
}

export function parseBigInt(value: string | null | undefined): bigint | null {
  if (!value || !/^\d+$/.test(value)) return null
  return BigInt(value)
}

export function parseDecimal(value: string | null | undefined): number | null {
  if (value == null || value === '') return null
  const num = Number(value)
  return Number.isFinite(num) ? num : null
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, value))
}

// BigInt 精确比例（保留两位小数精度，避免 > 2^53 计数溢出 Number）。
export function computeRatioPercent(numerator: bigint | null, denominator: bigint | null): number | null {
  if (numerator === null || denominator === null || denominator <= 0n) return null
  if (numerator <= 0n) return 0
  const scaled = (numerator * 10000n + denominator / 2n) / denominator
  return clampPercent(Number(scaled) / 100)
}

// 保留未舍入的浮点百分比，避免极小非零分段（如 40 / 1,000,000）在格式化展示前就被舍入为 0。
function computeExactRatioPercent(numerator: bigint, denominator: bigint): number {
  if (numerator <= 0n || denominator <= 0n) return 0
  if (numerator >= denominator) return 100
  const ratio = (Number(numerator) / Number(denominator)) * 100
  return Number.isFinite(ratio) ? clampPercent(ratio) : 0
}

export function computeSuccessRate(
  successCount: string | null | undefined,
  requestCount: string | null | undefined,
): number | null {
  return computeRatioPercent(parseBigInt(successCount), parseBigInt(requestCount))
}

export function computeCacheHitRate(
  cacheReadTokens: string | null | undefined,
  inputTokens: string | null | undefined,
): number | null {
  return computeRatioPercent(parseBigInt(cacheReadTokens), parseBigInt(inputTokens))
}

export function computeAverageMs(
  sumMs: string | null | undefined,
  samples: string | null | undefined,
): number | null {
  const sampleCount = parseBigInt(samples)
  if (sampleCount === null || sampleCount <= 0n) return null
  const sum = parseDecimal(sumMs)
  if (sum === null || sum < 0) return null
  return sum / Number(sampleCount)
}

export function computeBigIntDeltaPercent(current: bigint | null, previous: bigint | null): number | null {
  if (current === null || previous === null || previous <= 0n) return null
  const diff = current - previous
  const absDiff = diff < 0n ? -diff : diff
  const scaled = (absDiff * 1000n + previous / 2n) / previous
  const result = Number(scaled) / 10
  return diff < 0n ? -result : result
}

export function computeCostDeltaPercent(
  current: string | null | undefined,
  previous: string | null | undefined,
): number | null {
  return computeBigIntDeltaPercent(parseCurrencyCents(current), parseCurrencyCents(previous))
}

export function computePointsDelta(current: number | null, previous: number | null): number | null {
  if (current === null || previous === null) return null
  return Math.round((current - previous) * 100) / 100
}

export function formatPercent(value: number | null, decimals = 1): string {
  if (value === null || !Number.isFinite(value)) return '—'
  return `${value.toFixed(decimals)}%`
}

// 浮点相加可能得到 0.0999999…，留出极小容差，避免恰好 0.1% 被显示成「<0.1%」。
const SHARE_PERCENT_EPSILON = 1e-9

export function formatSharePercent(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—'
  if (value > 0 && value < 0.1 - SHARE_PERCENT_EPSILON) return '<0.1%'
  return `${value.toFixed(1)}%`
}

export function formatDelta(delta: number | null, unit: '%' | 'pp' = '%'): string {
  if (delta === null || !Number.isFinite(delta)) return '—'
  const decimals = unit === 'pp' ? 2 : 1
  const rounded = Number(delta.toFixed(decimals))
  const sign = rounded > 0 ? '+' : ''
  const suffix = unit === 'pp' ? ' pp' : '%'
  return `${sign}${rounded.toFixed(decimals)}${suffix}`
}

export function formatCentsToDecimal(cents: bigint): string {
  const whole = cents / 100n
  const frac = cents % 100n
  return `${whole.toString()}.${frac.toString().padStart(2, '0')}`
}

// 统一格式化 Insights 毫秒时长（排行表 TTFT / 延迟及后续指标卡与提示框共用）：
// 毫秒取整、秒统一保留 2 位小数（不裁尾部 0），保持既有 ms / s / m 切换阈值。
export function formatDurationMs(value: number | null): string {
  if (value === null || !Number.isFinite(value) || value < 0) return '—'
  if (value === 0) return '0 ms'
  if (value < 1) return '<1 ms'
  const roundedMs = Math.round(value)
  if (roundedMs < 1000) return `${roundedMs} ms`
  const centiSeconds = Math.round(value / 10)
  if (centiSeconds < 6000) {
    const whole = Math.floor(centiSeconds / 100)
    const frac = String(centiSeconds % 100).padStart(2, '0')
    return `${whole}.${frac} s`
  }
  const normalized = value < 60000 ? '60000' : BigInt(Math.floor(value)).toString()
  return formatDuration(normalized)
}

function rateToString(rate: number | null): string | null {
  return rate === null ? null : rate.toFixed(2)
}

export function deriveOverviewKpis(overview: OverviewResponse | null): OverviewKpis {
  if (!overview || overview.starts.length === 0) {
    const emptyMetric = (deltaUnit: '%' | 'pp' = '%'): KpiMetric => ({
      yesterdayRaw: null,
      todayRaw: null,
      delta: null,
      deltaUnit,
      sparkline: [],
    })
    return {
      yesterdayDate: null,
      todayDate: null,
      sparklineDates: [],
      tokens: emptyMetric(),
      requests: emptyMetric(),
      models: emptyMetric(),
      successRate: emptyMetric('pp'),
      cost: emptyMetric(),
      hasAnyData: false,
    }
  }

  const len = overview.starts.length
  let todayIdx = -1
  for (let i = len - 1; i >= 0; i--) {
    if (overview.partial[i]) {
      todayIdx = i
      break
    }
  }
  const yesterdayIdx = todayIdx >= 0 ? todayIdx - 1 : len - 1
  const dayBeforeIdx = yesterdayIdx - 1

  const sparkEnd = yesterdayIdx >= 0 ? yesterdayIdx : -1
  const sparkStart = sparkEnd >= 0 ? Math.max(0, sparkEnd - 13) : 0
  const sparkIndices: number[] = []
  for (let i = sparkStart; i <= sparkEnd; i++) {
    sparkIndices.push(i)
  }

  const at = (arr: (string | null)[], idx: number): string | null =>
    idx >= 0 && idx < arr.length ? arr[idx] : null

  const { days } = overview

  const tokensYesterday = at(days.total_tokens, yesterdayIdx)
  const tokensDayBefore = at(days.total_tokens, dayBeforeIdx)
  const tokensToday = at(days.total_tokens, todayIdx)

  const reqYesterday = at(days.request_count, yesterdayIdx)
  const reqDayBefore = at(days.request_count, dayBeforeIdx)
  const reqToday = at(days.request_count, todayIdx)

  const modelsYesterday = at(days.model_count, yesterdayIdx)
  const modelsDayBefore = at(days.model_count, dayBeforeIdx)
  const modelsToday = at(days.model_count, todayIdx)

  const srYesterday = computeSuccessRate(at(days.success_count, yesterdayIdx), reqYesterday)
  const srDayBefore = computeSuccessRate(at(days.success_count, dayBeforeIdx), reqDayBefore)
  const srToday = computeSuccessRate(at(days.success_count, todayIdx), reqToday)

  const costYesterday = at(days.cost, yesterdayIdx)
  const costDayBefore = at(days.cost, dayBeforeIdx)
  const costToday = at(days.cost, todayIdx)

  const hasAnyData =
    days.total_tokens.some((v) => v !== null && v !== '0')
    || days.request_count.some((v) => v !== null && v !== '0')

  return {
    yesterdayDate: yesterdayIdx >= 0 ? overview.starts[yesterdayIdx] : null,
    todayDate: todayIdx >= 0 ? overview.starts[todayIdx] : null,
    sparklineDates: sparkIndices.map((i) => overview.starts[i]),
    tokens: {
      yesterdayRaw: tokensYesterday,
      todayRaw: tokensToday,
      delta: computeBigIntDeltaPercent(parseBigInt(tokensYesterday), parseBigInt(tokensDayBefore)),
      deltaUnit: '%',
      sparkline: sparkIndices.map((i) => parseDecimal(days.total_tokens[i])),
    },
    requests: {
      yesterdayRaw: reqYesterday,
      todayRaw: reqToday,
      delta: computeBigIntDeltaPercent(parseBigInt(reqYesterday), parseBigInt(reqDayBefore)),
      deltaUnit: '%',
      sparkline: sparkIndices.map((i) => parseDecimal(days.request_count[i])),
    },
    models: {
      yesterdayRaw: modelsYesterday,
      todayRaw: modelsToday,
      delta: computeBigIntDeltaPercent(parseBigInt(modelsYesterday), parseBigInt(modelsDayBefore)),
      deltaUnit: '%',
      sparkline: sparkIndices.map((i) => parseDecimal(days.model_count[i])),
    },
    successRate: {
      yesterdayRaw: rateToString(srYesterday),
      todayRaw: rateToString(srToday),
      delta: computePointsDelta(srYesterday, srDayBefore),
      deltaUnit: 'pp',
      sparkline: sparkIndices.map((i) => computeSuccessRate(days.success_count[i], days.request_count[i])),
    },
    cost: {
      yesterdayRaw: costYesterday,
      todayRaw: costToday,
      delta: computeCostDeltaPercent(costYesterday, costDayBefore),
      deltaUnit: '%',
      sparkline: sparkIndices.map((i) => parseDecimal(days.cost[i])),
    },
    hasAnyData,
  }
}

function columnarFieldForRankBy(rankBy: InsightsRankBy): 'total_tokens' | 'request_count' | 'cost' {
  if (rankBy === 'requests') return 'request_count'
  if (rankBy === 'cost') return 'cost'
  return 'total_tokens'
}

function extractBucketArray(metrics: ColumnarMetrics, rankBy: InsightsRankBy): (string | null)[] {
  return metrics[columnarFieldForRankBy(rankBy)]
}

function toExactIntegerUnit(value: string | null, rankBy: InsightsRankBy): bigint | null {
  if (value === null) return null
  return rankBy === 'cost' ? parseCurrencyCents(value) : parseBigInt(value)
}

export function deriveTopModelsChartData(
  models: ModelsResponse | null,
  valueMode: ValueMode,
  scaleMode: ScaleMode,
  otherLabel: string,
): TopModelsChartData {
  if (!models || models.starts.length === 0) {
    return {
      starts: [],
      partial: [],
      series: [],
      bucketTotalsRaw: [],
      bucketTotalsNumeric: [],
      hasAnyData: false,
    }
  }

  const rankBy = models.rank_by
  const len = models.starts.length
  const totalRawArr = extractBucketArray(models.total, rankBy)
  const bucketTotalsNumeric = totalRawArr.map((v) => parseDecimal(v))
  const colorMap = buildModelColorMap(models.series.map((s) => s.model))

  const rawSeriesList: Array<{
    key: string
    label: string
    color: string
    isOther: boolean
    rawValues: (string | null)[]
  }> = models.series.map((entry) => ({
    key: entry.model,
    label: entry.model,
    color: colorMap.get(entry.model) ?? OTHER_MODEL_COLOR,
    isOther: false,
    rawValues: extractBucketArray(entry, rankBy),
  }))

  if (models.other) {
    const otherRaw = extractBucketArray(models.other, rankBy)
    const hasPositiveOther = otherRaw.some((v) => {
      const n = parseDecimal(v)
      return n !== null && n > 0
    })
    if (hasPositiveOther) {
      rawSeriesList.push({
        key: '__other__',
        label: otherLabel,
        color: OTHER_MODEL_COLOR,
        isOther: true,
        rawValues: otherRaw,
      })
    }
  }

  // 百分比分母按该桶实际展示分项（series + other）之和计算，
  // 避免花费按分单独舍入后各项除以接口合计导致总百分比超过 100%；金额合计仍保留接口原值。
  const percentDenExactArr: bigint[] = new Array(len).fill(0n)
  if (valueMode === 'percent') {
    for (const item of rawSeriesList) {
      for (let i = 0; i < len; i++) {
        const exact = toExactIntegerUnit(item.rawValues[i], rankBy)
        if (exact !== null && exact > 0n) {
          percentDenExactArr[i] += exact
        }
      }
    }
  }

  const mapSeriesValues = (rawArr: (string | null)[]): (number | null)[] => {
    const out: (number | null)[] = new Array(len)
    for (let i = 0; i < len; i++) {
      const raw = rawArr[i]
      if (raw === null) {
        out[i] = null
        continue
      }
      if (valueMode === 'percent') {
        const numExact = toExactIntegerUnit(raw, rankBy)
        const denExact = percentDenExactArr[i]
        // 用未舍入的比例，避免极小非零分项先被舍入为 0（提示框显示 <0.1%，对数坐标也不丢段）。
        const pct = numExact === null || denExact <= 0n ? null : computeExactRatioPercent(numExact, denExact)
        if (pct === null) {
          out[i] = null
        } else if (scaleMode === 'log' && pct <= 0) {
          // 对数坐标不允许 0 值；置为 null 使堆叠柱仅绘制正值段。
          out[i] = null
        } else {
          out[i] = pct
        }
      } else {
        const numeric = parseDecimal(raw)
        if (numeric === null) {
          out[i] = null
        } else if (scaleMode === 'log' && numeric <= 0) {
          out[i] = null
        } else {
          out[i] = numeric
        }
      }
    }
    return out
  }

  const items: TopModelsSeriesItem[] = rawSeriesList.map((entry) => ({
    key: entry.key,
    label: entry.label,
    color: entry.color,
    isOther: entry.isOther,
    values: mapSeriesValues(entry.rawValues),
    rawValues: entry.rawValues,
  }))

  const hasAnyData =
    items.length > 0
    && bucketTotalsNumeric.some((v) => v !== null && v > 0)

  return {
    starts: models.starts,
    partial: models.partial,
    series: items,
    bucketTotalsRaw: totalRawArr,
    bucketTotalsNumeric,
    hasAnyData,
  }
}

export function derivePeriodShare(
  models: ModelsResponse | null,
  otherLabel: string,
): PeriodShareData {
  const rankBy: InsightsRankBy = models?.rank_by ?? 'tokens'
  if (!models || models.models.length === 0) {
    return { rankBy, totalRaw: null, slices: [], hasAnyData: false }
  }

  const colorMap = buildModelColorMap(models.series.map((s) => s.model))
  const topSet = new Set(models.series.map((s) => s.model))
  const byModel = new Map(models.models.map((item) => [item.model, item]))

  const exactForModel = (modelName: string): bigint | null => {
    const summary = byModel.get(modelName)
    if (!summary) return null
    if (rankBy === 'requests') return parseBigInt(summary.current.request_count)
    if (rankBy === 'cost') return parseCurrencyCents(summary.cost)
    return parseBigInt(summary.current.total_tokens)
  }

  let totalExact = 0n
  let hasAnyPriced = false
  for (const item of models.models) {
    const exact = exactForModel(item.model)
    if (exact !== null) {
      if (exact > 0n) hasAnyPriced = true
      totalExact += exact
    }
  }

  if (totalExact <= 0n || !hasAnyPriced) {
    return { rankBy, totalRaw: null, slices: [], hasAnyData: false }
  }

  const formatRaw = (exact: bigint): string =>
    rankBy === 'cost' ? formatCentsToDecimal(exact) : exact.toString()

  const toNumeric = (exact: bigint): number =>
    rankBy === 'cost' ? Number(exact) / 100 : Number(exact)

  const slices: ShareSlice[] = []
  for (const seriesItem of models.series) {
    const exact = exactForModel(seriesItem.model)
    if (exact === null || exact <= 0n) continue
    const sharePercent = computeExactRatioPercent(exact, totalExact)
    slices.push({
      key: seriesItem.model,
      label: seriesItem.model,
      color: colorMap.get(seriesItem.model) ?? OTHER_MODEL_COLOR,
      isOther: false,
      rawValue: formatRaw(exact),
      numericValue: toNumeric(exact),
      sharePercent,
    })
  }

  let otherExact = 0n
  for (const item of models.models) {
    if (topSet.has(item.model)) continue
    const exact = exactForModel(item.model)
    if (exact !== null && exact > 0n) {
      otherExact += exact
    }
  }
  if (otherExact > 0n) {
    slices.push({
      key: '__other__',
      label: otherLabel,
      color: OTHER_MODEL_COLOR,
      isOther: true,
      rawValue: formatRaw(otherExact),
      numericValue: toNumeric(otherExact),
      sharePercent: computeExactRatioPercent(otherExact, totalExact),
    })
  }

  return {
    rankBy,
    totalRaw: formatRaw(totalExact),
    slices,
    hasAnyData: slices.length > 0,
  }
}

export function deriveRankingRows(
  models: ModelsResponse | null,
  locale: Locale,
): ModelRankingRow[] {
  if (!models || models.models.length === 0) return []

  const colorMap = buildModelColorMap(models.series.map((s) => s.model))

  let totalTokens = 0n
  for (const item of models.models) {
    totalTokens += parseBigInt(item.current.total_tokens) ?? 0n
  }

  const rows: ModelRankingRow[] = []
  for (const item of models.models) {
    // 接口 models[] 只返回本期完整日有用量的模型，这里直接按原样展示。
    const tokensBigInt = parseBigInt(item.current.total_tokens) ?? 0n
    const requestsBigInt = parseBigInt(item.current.request_count) ?? 0n
    const vendor = classifyModelVendor(item.model)
    const prevTokens = item.previous ? parseBigInt(item.previous.total_tokens) : null
    rows.push({
      model: item.model,
      vendor,
      vendorLabel: formatVendorLabel(vendor, locale),
      rankColor: colorMap.get(item.model) ?? null,
      tokensRaw: item.current.total_tokens,
      tokensBigInt,
      sharePercent: totalTokens > 0n ? computeExactRatioPercent(tokensBigInt, totalTokens) : null,
      deltaPercent: item.previous ? computeBigIntDeltaPercent(tokensBigInt, prevTokens) : null,
      requestsRaw: item.current.request_count,
      requestsBigInt,
      successRate: computeSuccessRate(item.current.success_count, item.current.request_count),
      ttftMs: computeAverageMs(item.current.ttft_sum_ms, item.current.ttft_samples),
      latencyMs: computeAverageMs(item.current.latency_sum_ms, item.current.latency_samples),
      cacheHitRate: computeCacheHitRate(item.current.cache_read_tokens, item.current.input_tokens),
      costRaw: item.cost,
      costCents: parseCurrencyCents(item.cost),
    })
  }

  return rows
}

function compareNullableNumber(a: number | null, b: number | null, dir: SortDirection): number {
  if (a === null && b === null) return 0
  if (a === null) return 1
  if (b === null) return -1
  return dir === 'asc' ? a - b : b - a
}

function compareNullableBigInt(a: bigint | null, b: bigint | null, dir: SortDirection): number {
  if (a === null && b === null) return 0
  if (a === null) return 1
  if (b === null) return -1
  if (a === b) return 0
  const cmp = a < b ? -1 : 1
  return dir === 'asc' ? cmp : -cmp
}

export function sortRankingRows(
  rows: readonly ModelRankingRow[],
  sortKey: RankingSortKey,
  sortDir: SortDirection,
): ModelRankingRow[] {
  const copy = [...rows]
  copy.sort((a, b) => {
    let cmp = 0
    switch (sortKey) {
      case 'model':
        cmp = a.model.localeCompare(b.model, undefined, { sensitivity: 'base' })
        cmp = sortDir === 'asc' ? cmp : -cmp
        break
      case 'vendor':
        cmp = a.vendorLabel.localeCompare(b.vendorLabel, undefined, { sensitivity: 'base' })
        cmp = sortDir === 'asc' ? cmp : -cmp
        break
      case 'tokens':
      case 'share':
        // 份额分母均为总 Tokens，直接按精确 BigInt 排序可避免长尾 0.0% 并列后按降序回退。
        cmp = compareNullableBigInt(a.tokensBigInt, b.tokensBigInt, sortDir)
        break
      case 'delta':
        cmp = compareNullableNumber(a.deltaPercent, b.deltaPercent, sortDir)
        break
      case 'requests':
        cmp = compareNullableBigInt(a.requestsBigInt, b.requestsBigInt, sortDir)
        break
      case 'successRate':
        cmp = compareNullableNumber(a.successRate, b.successRate, sortDir)
        break
      case 'ttftMs':
        cmp = compareNullableNumber(a.ttftMs, b.ttftMs, sortDir)
        break
      case 'latencyMs':
        cmp = compareNullableNumber(a.latencyMs, b.latencyMs, sortDir)
        break
      case 'cacheHitRate':
        cmp = compareNullableNumber(a.cacheHitRate, b.cacheHitRate, sortDir)
        break
      case 'cost':
        cmp = compareNullableBigInt(a.costCents, b.costCents, sortDir)
        break
    }
    if (cmp !== 0) return cmp
    if (a.tokensBigInt !== b.tokensBigInt) {
      return a.tokensBigInt > b.tokensBigInt ? -1 : 1
    }
    return a.model.localeCompare(b.model, undefined, { sensitivity: 'base' })
  })
  return copy
}

export interface TokenCountsInput {
  total_tokens: string | null | undefined
  input_tokens: string | null | undefined
  output_tokens: string | null | undefined
  cache_read_tokens: string | null | undefined
  cache_write_tokens: string | null | undefined
  reasoning_tokens: string | null | undefined
}

export interface TokenBreakdown {
  total: bigint
  raw: Record<TokenSegmentKey, bigint>
  percents: Record<TokenSegmentKey, number>
}

export type TokenProfileMetricKind = 'percent' | 'count'

export interface TokenProfileMetric {
  key: TokenProfileMetricKey
  kind: TokenProfileMetricKind
  color: string
  /** 是否属于部分占整体型比例（受限于 [0, 100%] 纵轴上限）。 */
  boundedPercent: boolean
  /** 本期完整 UTC 日的计数先求和再相除；分母为 0 或无完整日数据时为 null。 */
  periodValue: number | null
  /** 仅用于 avgTokensPerRequest 悬停展示的数值串（大数缩写时为整数，未缩写时与卡片展示一致）。 */
  periodExactRaw: string | null
  /** 格式化后的本期数值展示文本；无数据时为 '—'。 */
  periodFormatted: string
  /** 每个桶独立计算的数值序列（含末尾进行中桶）；空桶或分母为 0 为 null。 */
  values: (number | null)[]
  /** 每个桶格式化后的提示框展示文本；空桶或分母为 0 为 null。 */
  bucketFormatted: (string | null)[]
}

export interface TokenProfileData {
  starts: string[]
  partial: boolean[]
  metrics: TokenProfileMetric[]
  hasAnyData: boolean
}

export interface TokenCompositionDonutData {
  totalRaw: string | null
  slices: ShareSlice[]
  hasAnyData: boolean
}

export interface TopCacheSaver {
  model: string
  color: string
  rawValue: string
  formatted: string
  cents: bigint
  sharePercent: number
}

export interface CacheSavingsSummary {
  /** 未舍入累加后的精确十进制美元字符串；全部缺价、无模型或无任何正向节省时为 null。 */
  totalRaw: string | null
  /** 按花费格式舍入并格式化后的展示文本；全部算不了或无任何节省时为 '—'。 */
  formatted: string
  comparison: {
    beforeSavings: string
    estimatedCost: string
    ratePercent: number
  } | null
  pricedCount: number
  missingCount: number
  topSavers: TopCacheSaver[]
  hasModels: boolean
}

function clampNonNegativeBigInt(value: bigint): bigint {
  return value > 0n ? value : 0n
}

// 用 BigInt 精确计算百分比（放大 1e8 保留 6 位小数），避免 > 2^53 计数精度损失且不吞掉小比例。
function computeBigIntRatioPercent(
  numerator: bigint,
  denominator: bigint,
  clamp100: boolean,
): number | null {
  if (denominator <= 0n) return null
  if (numerator <= 0n) return 0
  if (clamp100 && numerator >= denominator) return 100
  const scaled = (numerator * 100_000_000n + denominator / 2n) / denominator
  const value = Number(scaled) / 1_000_000
  if (!Number.isFinite(value)) return clamp100 ? 100 : null
  return clamp100 ? clampPercent(value) : Math.max(0, value)
}

function computeBigIntAverageCount(
  numerator: bigint,
  denominator: bigint,
): { numeric: number; exactRaw: string; formatted: string } | null {
  if (denominator <= 0n) return null
  if (numerator <= 0n) {
    return { numeric: 0, exactRaw: '0', formatted: '0' }
  }
  const roundedInt = (numerator + denominator / 2n) / denominator
  const scaled2 = (numerator * 100n + denominator / 2n) / denominator
  const numeric = Number(scaled2) / 100
  if (!Number.isFinite(numeric)) return null
  if (roundedInt >= 1000n) {
    const exactRaw = roundedInt.toString()
    return {
      numeric,
      exactRaw,
      formatted: formatCount(exactRaw),
    }
  }
  if (numerator % denominator === 0n) {
    const exact = (numerator / denominator).toString()
    return { numeric, exactRaw: exact, formatted: exact }
  }
  const formatted = numeric < 10 ? Number(numeric.toFixed(2)).toString() : roundedInt.toString()
  return {
    numeric,
    exactRaw: formatted,
    formatted,
  }
}

export function formatAdaptivePercent(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—'
  if (value === 0) return '0.0%'
  const abs = Math.abs(value)
  if (abs >= 10) return `${value.toFixed(1)}%`
  if (abs >= 0.01) return `${value.toFixed(2)}%`
  if (abs >= 0.001) return `${value.toFixed(3)}%`
  return '<0.001%'
}

interface TokenProfileMetricSpec {
  key: TokenProfileMetricKey
  kind: TokenProfileMetricKind
  boundedPercent: boolean
  numeratorField: keyof Pick<
    ColumnarMetrics,
    'cache_read_tokens' | 'total_tokens' | 'output_tokens' | 'reasoning_tokens'
  >
  denominatorField: keyof Pick<
    ColumnarMetrics,
    'input_tokens' | 'request_count' | 'output_tokens'
  >
}

const TOKEN_PROFILE_SPECS: readonly TokenProfileMetricSpec[] = [
  {
    key: 'cacheHitRate',
    kind: 'percent',
    boundedPercent: true,
    numeratorField: 'cache_read_tokens',
    denominatorField: 'input_tokens',
  },
  {
    key: 'avgTokensPerRequest',
    kind: 'count',
    boundedPercent: false,
    numeratorField: 'total_tokens',
    denominatorField: 'request_count',
  },
  {
    key: 'outputInputRatio',
    kind: 'percent',
    boundedPercent: false,
    numeratorField: 'output_tokens',
    denominatorField: 'input_tokens',
  },
  {
    key: 'reasoningOutputRatio',
    kind: 'percent',
    boundedPercent: true,
    numeratorField: 'reasoning_tokens',
    denominatorField: 'output_tokens',
  },
] as const

export function deriveTokenProfile(models: ModelsResponse | null): TokenProfileData {
  if (!models || models.starts.length === 0) {
    return {
      starts: [],
      partial: [],
      metrics: TOKEN_PROFILE_SPECS.map((spec) => ({
        key: spec.key,
        kind: spec.kind,
        color: TOKEN_PROFILE_COLORS[spec.key],
        boundedPercent: spec.boundedPercent,
        periodValue: null,
        periodExactRaw: null,
        periodFormatted: '—',
        values: [],
        bucketFormatted: [],
      })),
      hasAnyData: false,
    }
  }

  const len = models.starts.length
  const { total } = models

  const metrics: TokenProfileMetric[] = TOKEN_PROFILE_SPECS.map((spec) => {
    const numArr = total[spec.numeratorField]
    const denArr = total[spec.denominatorField]
    const values = new Array<number | null>(len).fill(null)
    const bucketFormatted = new Array<string | null>(len).fill(null)
    // 周视图的进行中桶也包含已结束的日子。本期值用截至昨天的模型汇总，趋势仍用含今天的桶。
    let periodNum = 0n
    let periodDen = 0n
    for (const { current } of models.models) {
      const num = parseBigInt(current[spec.numeratorField])
      const den = parseBigInt(current[spec.denominatorField])
      if (num === null || den === null) continue
      periodNum += num
      periodDen += den
    }

    for (let i = 0; i < len; i++) {
      const num = parseBigInt(numArr[i])
      const den = parseBigInt(denArr[i])
      if (num === null || den === null || den <= 0n) {
        continue
      }
      if (spec.kind === 'percent') {
        const pct = computeBigIntRatioPercent(num, den, spec.boundedPercent)
        values[i] = pct
        bucketFormatted[i] = pct !== null ? formatAdaptivePercent(pct) : null
      } else {
        const avg = computeBigIntAverageCount(num, den)
        if (avg) {
          values[i] = avg.numeric
          bucketFormatted[i] = avg.formatted
        }
      }
    }

    if (spec.kind === 'percent') {
      const periodValue = computeBigIntRatioPercent(periodNum, periodDen, spec.boundedPercent)
      return {
        key: spec.key,
        kind: spec.kind,
        color: TOKEN_PROFILE_COLORS[spec.key],
        boundedPercent: spec.boundedPercent,
        periodValue,
        periodExactRaw: null,
        periodFormatted: formatAdaptivePercent(periodValue),
        values,
        bucketFormatted,
      }
    }

    const periodAvg = computeBigIntAverageCount(periodNum, periodDen)
    return {
      key: spec.key,
      kind: spec.kind,
      color: TOKEN_PROFILE_COLORS[spec.key],
      boundedPercent: spec.boundedPercent,
      periodValue: periodAvg?.numeric ?? null,
      periodExactRaw: periodAvg?.exactRaw ?? null,
      periodFormatted: periodAvg?.formatted ?? '—',
      values,
      bucketFormatted,
    }
  })

  const hasAnyData = metrics.some((metric) => metric.values.some((v) => v !== null))

  return {
    starts: models.starts,
    partial: models.partial,
    metrics,
    hasAnyData,
  }
}

// 模型详情环形图使用的 6 段 Token 构成 BigInt 计算：
// output_tokens 已包含推理量，因此非推理输出 = output - reasoning；
// 负数差值（接口数据异常时）按 0 处理，分母默认为 total_tokens。
export function computeTokenBreakdown(counts: TokenCountsInput | null | undefined): TokenBreakdown | null {
  if (!counts) return null
  const total = parseBigInt(counts.total_tokens)
  if (total === null || total <= 0n) return null

  const input = parseBigInt(counts.input_tokens) ?? 0n
  const output = parseBigInt(counts.output_tokens) ?? 0n
  const cacheRead = parseBigInt(counts.cache_read_tokens) ?? 0n
  const cacheWrite = parseBigInt(counts.cache_write_tokens) ?? 0n
  const reasoning = parseBigInt(counts.reasoning_tokens) ?? 0n

  const raw: Record<TokenSegmentKey, bigint> = {
    uncachedInput: clampNonNegativeBigInt(input - cacheRead - cacheWrite),
    cacheRead: clampNonNegativeBigInt(cacheRead),
    cacheWrite: clampNonNegativeBigInt(cacheWrite),
    nonReasoningOutput: clampNonNegativeBigInt(output - reasoning),
    reasoning: clampNonNegativeBigInt(reasoning),
    other: clampNonNegativeBigInt(total - input - output),
  }

  // 正常数据满足 partsSum === total；异常负差值被截断为 0 导致分项之和大于 total 时，以 partsSum 归一化避免百分比溢出。
  let partsSum = 0n
  for (const key of TOKEN_SEGMENT_ORDER) {
    partsSum += raw[key]
  }
  const denom = partsSum > total ? partsSum : total

  const percents = {} as Record<TokenSegmentKey, number>
  for (const key of TOKEN_SEGMENT_ORDER) {
    percents[key] = computeExactRatioPercent(raw[key], denom)
  }

  return { total, raw, percents }
}

export function deriveTokenCompositionDonut(
  summary: MetricsSummary | null | undefined,
  segmentLabels: Record<TokenSegmentKey, string>,
): TokenCompositionDonutData {
  const breakdown = computeTokenBreakdown(summary)
  if (!breakdown) {
    return { totalRaw: null, slices: [], hasAnyData: false }
  }

  const slices: ShareSlice[] = []
  for (const key of TOKEN_SEGMENT_ORDER) {
    const count = breakdown.raw[key]
    if (count <= 0n) continue
    slices.push({
      key,
      label: segmentLabels[key],
      color: TOKEN_SEGMENT_COLORS[key],
      isOther: key === 'other',
      rawValue: count.toString(),
      numericValue: breakdown.percents[key],
      sharePercent: breakdown.percents[key],
    })
  }

  return {
    totalRaw: breakdown.total.toString(),
    slices,
    hasAnyData: slices.length > 0,
  }
}

interface ExactDecimal {
  value: bigint
  scale: number
}

function parseSignedDecimal(raw: string | null | undefined): ExactDecimal | null {
  if (!raw) return null
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(raw.trim())
  if (!match) return null
  const negative = match[1] === '-'
  const whole = match[2]
  const frac = match[3] ?? ''
  const digits = BigInt(whole + frac)
  return {
    value: negative ? -digits : digits,
    scale: frac.length,
  }
}

export function formatSignedCurrency(raw: string): string {
  const parsed = parseSignedDecimal(raw)
  if (!parsed) return raw
  const negative = parsed.value < 0n
  const abs = negative ? -parsed.value : parsed.value
  let absCents: bigint
  if (parsed.scale === 2) {
    absCents = abs
  } else if (parsed.scale < 2) {
    absCents = abs * (10n ** BigInt(2 - parsed.scale))
  } else {
    const divisor = 10n ** BigInt(parsed.scale - 2)
    absCents = (abs + divisor / 2n) / divisor
  }
  if (absCents === 0n) return formatCurrency('0.00')
  const formatted = formatCurrency(formatCentsToDecimal(absCents))
  return negative ? `-${formatted}` : formatted
}

function exactDecimalToSignedCents(dec: ExactDecimal): bigint {
  const negative = dec.value < 0n
  const abs = negative ? -dec.value : dec.value
  let absCents: bigint
  if (dec.scale === 2) {
    absCents = abs
  } else if (dec.scale < 2) {
    absCents = abs * (10n ** BigInt(2 - dec.scale))
  } else {
    const divisor = 10n ** BigInt(dec.scale - 2)
    absCents = (abs + divisor / 2n) / divisor
  }
  return negative ? -absCents : absCents
}

// 未舍入累加各模型的 cache_savings（按最高小数位对齐后用 BigInt 求和），
// 同时以美分 BigInt 统计正向节省排名前 5 的模型及占全部可算节省模型的百分比。
export function deriveCacheSavingsSummary(models: ModelsResponse | null): CacheSavingsSummary {
  if (!models || models.models.length === 0) {
    return {
      totalRaw: null,
      formatted: '—',
      comparison: null,
      pricedCount: 0,
      missingCount: 0,
      topSavers: [],
      hasModels: false,
    }
  }

  const colorMap = buildModelColorMap(models.series.map((s) => s.model))
  const parsedSavings: ExactDecimal[] = []
  const positiveCandidates: Array<{
    model: string
    rawValue: string
    cents: bigint
  }> = []
  let missingCount = 0
  let totalPricedCents = 0n
  let costCents = 0n

  // 节省与花费必须覆盖同一批模型，包括节省为零或负数的模型，不能用全站花费或仅取前五名。
  for (const item of models.models) {
    const parsed = parseSignedDecimal(item.cache_savings)
    const cost = parseCurrencyCents(item.cost)
    if (parsed === null || cost === null) {
      missingCount += 1
      continue
    }
    costCents += cost
    parsedSavings.push(parsed)
    const cents = exactDecimalToSignedCents(parsed)
    totalPricedCents += cents
    if (cents > 0n && item.cache_savings !== null) {
      positiveCandidates.push({
        model: item.model,
        rawValue: item.cache_savings,
        cents,
      })
    }
  }

  if (parsedSavings.length === 0) {
    return {
      totalRaw: null,
      formatted: '—',
      comparison: null,
      pricedCount: 0,
      missingCount,
      topSavers: [],
      hasModels: true,
    }
  }

  let maxScale = 2
  for (const dec of parsedSavings) {
    if (dec.scale > maxScale) maxScale = dec.scale
  }

  let sum = 0n
  for (const dec of parsedSavings) {
    const shift = maxScale - dec.scale
    sum += shift === 0 ? dec.value : dec.value * (10n ** BigInt(shift))
  }

  // 全部可计价模型没有任何正向节省时，走空态（显示「—」，不展示列表）。
  if (sum <= 0n) {
    return {
      totalRaw: null,
      formatted: '—',
      comparison: null,
      pricedCount: parsedSavings.length,
      missingCount,
      topSavers: [],
      hasModels: true,
    }
  }

  const factor = 10n ** BigInt(maxScale)
  const whole = sum / factor
  let frac = (sum % factor).toString().padStart(maxScale, '0')
  while (frac.length > 2 && frac.endsWith('0')) {
    frac = frac.slice(0, -1)
  }
  const totalRaw = `${whole.toString()}.${frac}`
  // 将缓存读取还原为普通输入计价。先对齐精度再相加，只在展示美元时舍入到美分。
  const beforeSavings = costCents * (factor / 100n) + sum
  const beforeCents = exactDecimalToSignedCents({ value: beforeSavings, scale: maxScale })

  positiveCandidates.sort((a, b) => {
    if (a.cents !== b.cents) return b.cents > a.cents ? 1 : -1
    return a.model.localeCompare(b.model, undefined, { sensitivity: 'base' })
  })

  const topSavers: TopCacheSaver[] = totalPricedCents > 0n
    ? positiveCandidates.slice(0, 5).map((item) => ({
      model: item.model,
      color: colorMap.get(item.model) ?? OTHER_MODEL_COLOR,
      rawValue: item.rawValue,
      formatted: formatCurrency(item.rawValue),
      cents: item.cents,
      sharePercent: computeExactRatioPercent(item.cents, totalPricedCents),
    }))
    : []

  return {
    totalRaw,
    formatted: formatSignedCurrency(totalRaw),
    comparison: {
      beforeSavings: formatCurrency(formatCentsToDecimal(beforeCents)),
      estimatedCost: formatCurrency(formatCentsToDecimal(costCents)),
      ratePercent: computeExactRatioPercent(sum, beforeSavings),
    },
    pricedCount: parsedSavings.length,
    missingCount,
    topSavers,
    hasModels: true,
  }
}

export function computeNumberDeltaPercent(
  current: number | null,
  previous: number | null,
): number | null {
  if (
    current === null
    || previous === null
    || !Number.isFinite(current)
    || !Number.isFinite(previous)
    || previous <= 0
  ) {
    return null
  }
  return Math.round(((current - previous) / previous) * 1000) / 10
}

export interface ModelDetailKpiItem {
  id: 'tokens' | 'requests' | 'successRate' | 'ttft' | 'latency' | 'cost'
  formatted: string
  exactRaw: string | null
  exactKind?: 'count' | 'currency' | 'durationMs'
  exactMs?: number | null
  delta: number | null
  deltaUnit: '%' | 'pp'
  lowerIsBetter: boolean
}

export interface ModelDetailTokensSeries {
  starts: string[]
  partial: boolean[]
  values: (number | null)[]
  rawValues: (string | null)[]
  hasAnyData: boolean
}

export interface ModelDetailLatencySeries {
  starts: string[]
  partial: boolean[]
  ttftValues: (number | null)[]
  latencyValues: (number | null)[]
  hasAnyData: boolean
}

export interface ModelDetailSuccessRateSeries {
  starts: string[]
  partial: boolean[]
  values: (number | null)[]
  successRaw: (string | null)[]
  requestRaw: (string | null)[]
  hasAnyData: boolean
}

export interface ModelDetailDerived {
  hasPrevious: boolean
  kpis: ModelDetailKpiItem[]
  tokensChart: ModelDetailTokensSeries
  latencyChart: ModelDetailLatencySeries
  successRateChart: ModelDetailSuccessRateSeries
  compositionDonut: TokenCompositionDonutData
}

export function deriveModelDetailData(
  detail: ModelDetailResponse | null,
  segmentLabels: Record<TokenSegmentKey, string>,
): ModelDetailDerived | null {
  if (!detail) return null
  const { current, previous, buckets, starts, partial } = detail
  const hasPrevious = previous !== null

  const curTokens = parseBigInt(current.total_tokens)
  const prevTokens = previous ? parseBigInt(previous.total_tokens) : null
  const curRequests = parseBigInt(current.request_count)
  const prevRequests = previous ? parseBigInt(previous.request_count) : null
  const curSuccessRate = computeSuccessRate(current.success_count, current.request_count)
  const prevSuccessRate = previous
    ? computeSuccessRate(previous.success_count, previous.request_count)
    : null
  const curTtft = computeAverageMs(current.ttft_sum_ms, current.ttft_samples)
  const prevTtft = previous ? computeAverageMs(previous.ttft_sum_ms, previous.ttft_samples) : null
  const curLatency = computeAverageMs(current.latency_sum_ms, current.latency_samples)
  const prevLatency = previous
    ? computeAverageMs(previous.latency_sum_ms, previous.latency_samples)
    : null

  // 顺序与页面顶部 KPI 一致：Tokens、估算花费在前，其余按请求、成功率、TTFT、延迟。
  const kpis: ModelDetailKpiItem[] = [
    {
      id: 'tokens',
      formatted: formatCount(current.total_tokens),
      exactRaw: current.total_tokens,
      exactKind: 'count',
      delta: hasPrevious ? computeBigIntDeltaPercent(curTokens, prevTokens) : null,
      deltaUnit: '%',
      lowerIsBetter: false,
    },
    {
      id: 'cost',
      formatted: detail.cost !== null ? formatCurrency(detail.cost) : '—',
      exactRaw: detail.cost,
      exactKind: 'currency',
      delta: null,
      deltaUnit: '%',
      lowerIsBetter: false,
    },
    {
      id: 'requests',
      formatted: formatCount(current.request_count),
      exactRaw: current.request_count,
      exactKind: 'count',
      delta: hasPrevious ? computeBigIntDeltaPercent(curRequests, prevRequests) : null,
      deltaUnit: '%',
      lowerIsBetter: false,
    },
    {
      id: 'successRate',
      formatted: formatPercent(curSuccessRate, 2),
      exactRaw: null,
      delta: hasPrevious ? computePointsDelta(curSuccessRate, prevSuccessRate) : null,
      deltaUnit: 'pp',
      lowerIsBetter: false,
    },
    {
      id: 'ttft',
      formatted: formatDurationMs(curTtft),
      exactRaw: null,
      exactKind: 'durationMs',
      exactMs: curTtft,
      delta: hasPrevious ? computeNumberDeltaPercent(curTtft, prevTtft) : null,
      deltaUnit: '%',
      lowerIsBetter: true,
    },
    {
      id: 'latency',
      formatted: formatDurationMs(curLatency),
      exactRaw: null,
      exactKind: 'durationMs',
      exactMs: curLatency,
      delta: hasPrevious ? computeNumberDeltaPercent(curLatency, prevLatency) : null,
      deltaUnit: '%',
      lowerIsBetter: true,
    },
  ]

  const tokenValues = buckets.total_tokens.map((val) => {
    const parsed = parseDecimal(val)
    return parsed !== null && parsed > 0 ? parsed : val === '0' ? 0 : null
  })
  const ttftValues = starts.map((_, idx) =>
    computeAverageMs(buckets.ttft_sum_ms[idx], buckets.ttft_samples[idx]),
  )
  const latencyValues = starts.map((_, idx) =>
    computeAverageMs(buckets.latency_sum_ms[idx], buckets.latency_samples[idx]),
  )
  const successValues = starts.map((_, idx) =>
    computeSuccessRate(buckets.success_count[idx], buckets.request_count[idx]),
  )

  return {
    hasPrevious,
    kpis,
    tokensChart: {
      starts,
      partial,
      values: tokenValues,
      rawValues: buckets.total_tokens,
      hasAnyData: tokenValues.some((val) => val !== null && val > 0),
    },
    latencyChart: {
      starts,
      partial,
      ttftValues,
      latencyValues,
      hasAnyData: ttftValues.some((val) => val !== null) || latencyValues.some((val) => val !== null),
    },
    successRateChart: {
      starts,
      partial,
      values: successValues,
      successRaw: buckets.success_count,
      requestRaw: buckets.request_count,
      hasAnyData: successValues.some((val) => val !== null),
    },
    compositionDonut: deriveTokenCompositionDonut(current, segmentLabels),
  }
}
