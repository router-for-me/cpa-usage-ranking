import { formatDuration, parseCurrencyCents } from '../formatMetrics'
import type { Locale } from '../i18n'
import type {
  ColumnarMetrics,
  InsightsRankBy,
  ModelsResponse,
  OverviewResponse,
} from './api'
import { OTHER_MODEL_COLOR, buildModelColorMap } from './palette'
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
