import { LocalizedError } from '../i18n'
import {
  getInsightsCacheEpoch,
  modelsCacheKey,
  overviewCacheKey,
  prefetchInsightsWith,
  setCachedInsights,
  startInsightsPrefetch,
  modelDetailCacheKey,
} from './cache'

export class InsightsNotFoundError extends LocalizedError {}

export type InsightsGranularity = 'day' | 'week'
export type InsightsRankBy = 'tokens' | 'requests' | 'cost'
export type InsightsTop = number | 'all'

export interface ColumnarMetrics {
  total_tokens: (string | null)[]
  input_tokens: (string | null)[]
  output_tokens: (string | null)[]
  cache_read_tokens: (string | null)[]
  cache_write_tokens: (string | null)[]
  reasoning_tokens: (string | null)[]
  request_count: (string | null)[]
  success_count: (string | null)[]
  ttft_sum_ms: (string | null)[]
  ttft_samples: (string | null)[]
  latency_sum_ms: (string | null)[]
  latency_samples: (string | null)[]
  cost: (string | null)[]
}

export interface OverviewDays extends ColumnarMetrics {
  model_count: (string | null)[]
}

export interface OverviewResponse {
  generated_at: string
  today: string
  data_since: string
  cost_basis: string
  starts: string[]
  partial: boolean[]
  final: boolean[]
  days: OverviewDays
}

export interface ModelSeries extends ColumnarMetrics {
  model: string
}

export interface MetricsSummary {
  total_tokens: string
  input_tokens: string
  output_tokens: string
  cache_read_tokens: string
  cache_write_tokens: string
  reasoning_tokens: string
  request_count: string
  success_count: string
  ttft_sum_ms: string
  ttft_samples: string
  latency_sum_ms: string
  latency_samples: string
}

export interface ModelSummary {
  model: string
  current: MetricsSummary
  current_complete: MetricsSummary | null
  previous: MetricsSummary | null
  first_seen: string | null
  cost: string | null
  cache_savings: string | null
}

export interface ModelsResponse {
  generated_at: string
  today: string
  data_since: string
  cost_basis: string
  granularity: InsightsGranularity
  top: string
  rank_by: InsightsRankBy
  starts: string[]
  partial: boolean[]
  final: boolean[]
  total: ColumnarMetrics
  series: ModelSeries[]
  other: ColumnarMetrics | null
  models: ModelSummary[]
}

export interface ModelDetailResponse {
  generated_at: string
  today: string
  data_since: string
  cost_basis: string
  model: string
  granularity: InsightsGranularity
  starts: string[]
  partial: boolean[]
  final: boolean[]
  buckets: ColumnarMetrics
  current: MetricsSummary
  current_complete: MetricsSummary | null
  previous: MetricsSummary | null
  first_seen: string | null
  cost: string | null
  cache_savings: string | null
}

export interface ModelsQueryParams {
  granularity: InsightsGranularity
  rankBy: InsightsRankBy
  top?: InsightsTop
}

const REQUEST_TIMEOUT_MS = 12_000
const COLUMNAR_FIELDS: readonly (keyof ColumnarMetrics)[] = [
  'total_tokens',
  'input_tokens',
  'output_tokens',
  'cache_read_tokens',
  'cache_write_tokens',
  'reasoning_tokens',
  'request_count',
  'success_count',
  'ttft_sum_ms',
  'ttft_samples',
  'latency_sum_ms',
  'latency_samples',
  'cost',
]

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function isNullableStringArray(value: unknown, length: number): value is (string | null)[] {
  return Array.isArray(value)
    && value.length === length
    && value.every((item) => item === null || typeof item === 'string')
}

function hasColumnarMetrics(value: unknown, length: number): value is ColumnarMetrics {
  if (!isObject(value)) return false
  return COLUMNAR_FIELDS.every((field) => isNullableStringArray(value[field], length))
}

function hasTimelineShape(value: Record<string, unknown>): boolean {
  if (
    typeof value.generated_at !== 'string'
    || typeof value.today !== 'string'
    || typeof value.data_since !== 'string'
    || typeof value.cost_basis !== 'string'
    || !Array.isArray(value.starts)
    || !Array.isArray(value.partial)
    || !Array.isArray(value.final)
  ) {
    return false
  }
  const len = value.starts.length
  return value.partial.length === len
    && value.final.length === len
    && value.starts.every((item) => typeof item === 'string')
    && value.partial.every((item) => typeof item === 'boolean')
    && value.final.every((item) => typeof item === 'boolean')
}

function hasMetricsSummary(value: unknown): value is MetricsSummary {
  if (!isObject(value)) return false
  return typeof value.total_tokens === 'string'
    && typeof value.input_tokens === 'string'
    && typeof value.output_tokens === 'string'
    && typeof value.cache_read_tokens === 'string'
    && typeof value.cache_write_tokens === 'string'
    && typeof value.reasoning_tokens === 'string'
    && typeof value.request_count === 'string'
    && typeof value.success_count === 'string'
    && typeof value.ttft_sum_ms === 'string'
    && typeof value.ttft_samples === 'string'
    && typeof value.latency_sum_ms === 'string'
    && typeof value.latency_samples === 'string'
}

function hasModelSummary(value: unknown): value is ModelSummary {
  return isObject(value)
    && typeof value.model === 'string'
    && hasMetricsSummary(value.current)
    && (value.current_complete === null || hasMetricsSummary(value.current_complete))
    && (value.previous === null || hasMetricsSummary(value.previous))
    && (value.first_seen === null || typeof value.first_seen === 'string')
    && (value.cost === null || typeof value.cost === 'string')
    && (value.cache_savings === null || typeof value.cache_savings === 'string')
}

function isOverviewResponse(value: unknown): value is OverviewResponse {
  if (!isObject(value) || !hasTimelineShape(value)) return false
  const len = (value.starts as string[]).length
  const days = value.days
  if (!isObject(days) || !isNullableStringArray(days.model_count, len)) return false
  return hasColumnarMetrics(days, len)
}

function isModelsResponse(value: unknown): value is ModelsResponse {
  if (!isObject(value) || !hasTimelineShape(value)) return false
  if (
    (value.granularity !== 'day' && value.granularity !== 'week')
    || typeof value.top !== 'string'
    || (value.rank_by !== 'tokens' && value.rank_by !== 'requests' && value.rank_by !== 'cost')
  ) {
    return false
  }
  const len = (value.starts as string[]).length
  if (!hasColumnarMetrics(value.total, len)) return false
  if (value.other !== null && !hasColumnarMetrics(value.other, len)) return false
  if (!Array.isArray(value.series) || !value.series.every((s) => isObject(s) && typeof s.model === 'string' && hasColumnarMetrics(s, len))) {
    return false
  }
  return Array.isArray(value.models) && value.models.every(hasModelSummary)
}

function isModelDetailResponse(value: unknown): value is ModelDetailResponse {
  if (!isObject(value) || !hasTimelineShape(value)) return false
  if (typeof value.model !== 'string' || (value.granularity !== 'day' && value.granularity !== 'week')) {
    return false
  }
  const len = (value.starts as string[]).length
  return hasColumnarMetrics(value.buckets, len)
    && hasMetricsSummary(value.current)
    && (value.current_complete === null || hasMetricsSummary(value.current_complete))
    && (value.previous === null || hasMetricsSummary(value.previous))
    && (value.first_seen === null || typeof value.first_seen === 'string')
    && (value.cost === null || typeof value.cost === 'string')
    && (value.cache_savings === null || typeof value.cache_savings === 'string')
}

async function fetchInsightsJson<T>(
  url: string,
  validate: (value: unknown) => value is T,
  signal: AbortSignal,
): Promise<T> {
  const controller = new AbortController()
  const cancel = () => controller.abort()
  signal.addEventListener('abort', cancel, { once: true })
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  try {
    signal.throwIfAborted()
    // 走浏览器默认缓存以配合服务端 ETag + Cache-Control: no-cache 的 304 条件验证。
    const response = await fetch(url, {
      signal: controller.signal,
      credentials: 'omit',
      headers: { Accept: 'application/json' },
    })
    if (!response.ok) {
      if (response.status === 429) {
        throw new LocalizedError((m) => m.insightsErrors.rateLimited)
      }
      if (response.status === 404) {
        throw new InsightsNotFoundError((m) => m.insightsErrors.notFound)
      }
      if (response.status === 503) {
        let code = ''
        try {
          const errBody: unknown = await response.json()
          if (isObject(errBody) && isObject(errBody.error) && typeof errBody.error.code === 'string') {
            code = errBody.error.code
          }
        } catch {
          // 忽略非 JSON 错误正文，按默认 503 提示处理。
        }
        throw code === 'insights_busy'
          ? new LocalizedError((m) => m.insightsErrors.busy)
          : new LocalizedError((m) => m.insightsErrors.unavailable)
      }
      throw new LocalizedError((m) => m.insightsErrors.statusFailed(response.status))
    }
    let data: unknown
    try {
      data = await response.json()
    } catch {
      throw new LocalizedError((m) => m.insightsErrors.invalidResponse)
    }
    if (!validate(data)) {
      throw new LocalizedError((m) => m.insightsErrors.invalidResponse)
    }
    return data
  } catch (error) {
    if (signal.aborted) throw signal.reason
    if (controller.signal.aborted) throw new LocalizedError((m) => m.insightsErrors.timeout)
    if (error instanceof TypeError) throw new LocalizedError((m) => m.insightsErrors.network)
    if (error instanceof Error) throw error
    throw new LocalizedError((m) => m.insightsErrors.generic)
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
  }
}

export async function fetchInsightsOverview(signal: AbortSignal): Promise<OverviewResponse> {
  const epoch = getInsightsCacheEpoch()
  const data = await fetchInsightsJson('/v1/insights/overview', isOverviewResponse, signal)
  setCachedInsights(overviewCacheKey(), data, Date.now(), epoch)
  return data
}

export async function fetchInsightsModels(
  query: ModelsQueryParams,
  signal: AbortSignal,
): Promise<ModelsResponse> {
  const top = query.top ?? 10
  const epoch = getInsightsCacheEpoch()
  const params = new URLSearchParams({
    granularity: query.granularity,
    top: String(top),
    rank_by: query.rankBy,
  })
  const data = await fetchInsightsJson(`/v1/insights/models?${params.toString()}`, isModelsResponse, signal)
  setCachedInsights(modelsCacheKey(query.granularity, query.rankBy, top), data, Date.now(), epoch)
  return data
}

export async function fetchInsightsModelDetail(
  model: string,
  granularity: InsightsGranularity,
  signal: AbortSignal,
): Promise<ModelDetailResponse> {
  const epoch = getInsightsCacheEpoch()
  const params = new URLSearchParams({ granularity })
  const url = `/v1/insights/models/${encodeURIComponent(model)}?${params.toString()}`
  const data = await fetchInsightsJson(url, isModelDetailResponse, signal)
  setCachedInsights(modelDetailCacheKey(model, granularity), data, Date.now(), epoch)
  return data
}

export function prefetchInsightsOverview(): void {
  void prefetchInsightsWith(overviewCacheKey(), fetchInsightsOverview)
}

export function prefetchInsightsModels(
  granularity: InsightsGranularity,
  rankBy: InsightsRankBy,
  top: InsightsTop = 10,
): (() => void) | null {
  const started = startInsightsPrefetch(
    modelsCacheKey(granularity, rankBy, top),
    (signal) => fetchInsightsModels({ granularity, rankBy, top }, signal),
  )
  return started?.cancel ?? null
}
