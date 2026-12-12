import { useCallback, useEffect, useState } from 'react'
import { formatLocalizedError, useI18n } from '../i18n'
import {
  InsightsNotFoundError,
  fetchInsightsModelDetail,
  fetchInsightsModels,
  fetchInsightsOverview,
  type InsightsGranularity,
  type InsightsRankBy,
  type ModelDetailResponse,
  type ModelsResponse,
  type OverviewResponse,
} from './api'
import {
  getCachedInsights,
  joinInFlightInsights,
  modelDetailCacheKey,
  modelsCacheKey,
  overviewCacheKey,
} from './cache'

type SnapshotResult<T> = {
  key: string
  data: T | null
  failed: boolean
  error: unknown
}

function isSameOverviewSnapshot(a: OverviewResponse | null, b: OverviewResponse): boolean {
  return Boolean(a && a.generated_at === b.generated_at && a.today === b.today && a.data_since === b.data_since)
}

function isSameModelsSnapshot(a: ModelsResponse | null, b: ModelsResponse): boolean {
  return Boolean(
    a
    && a.generated_at === b.generated_at
    && a.granularity === b.granularity
    && a.rank_by === b.rank_by
    && a.top === b.top,
  )
}

export function useInsightsOverview(enabled = true) {
  const { locale } = useI18n()
  const [attempt, setAttempt] = useState(0)
  const key = `overview/${attempt}`
  const cacheKey = overviewCacheKey()

  const [result, setResult] = useState<SnapshotResult<OverviewResponse>>(() => {
    const cached = enabled ? getCachedInsights<OverviewResponse>(cacheKey) : null
    return cached
      ? { key, data: cached.data, failed: false, error: null }
      : { key: '', data: null, failed: false, error: null }
  })

  const canUseCache = enabled && attempt === 0
  if (canUseCache && result.key !== key) {
    const cached = getCachedInsights<OverviewResponse>(cacheKey)
    if (cached) {
      setResult({ key, data: cached.data, failed: false, error: null })
    }
  }

  useEffect(() => {
    if (!enabled) return
    const cached = canUseCache ? getCachedInsights<OverviewResponse>(cacheKey) : null
    if (cached?.fresh) return

    const controller = new AbortController()
    let active = true
    const inFlight = canUseCache ? joinInFlightInsights<OverviewResponse>(cacheKey, controller.signal) : null
    const request = inFlight ?? fetchInsightsOverview(controller.signal)

    request.then((data) => {
      if (!active) return
      setResult((prev) => (
        prev.key === key && !prev.failed && isSameOverviewSnapshot(prev.data, data)
          ? prev
          : { key, data, failed: false, error: null }
      ))
    }).catch((error: unknown) => {
      if (!active) return
      if (cached) return
      setResult((prev) => ({ key, data: prev.data, failed: true, error }))
    })

    return () => {
      active = false
      controller.abort()
    }
  }, [cacheKey, canUseCache, enabled, key])

  const loading = result.key !== key
  const error = loading || !result.failed
    ? null
    : formatLocalizedError(result.error, (m) => m.insightsErrors.generic, locale)
  const retry = useCallback(() => {
    setAttempt((n) => n + 1)
  }, [])

  return { data: result.data, loading, error, retry }
}

export function useInsightsModels(
  granularity: InsightsGranularity,
  rankBy: InsightsRankBy,
  selectionVersion: number,
  enabled = true,
) {
  const { locale } = useI18n()
  const cacheKey = modelsCacheKey(granularity, rankBy, 10)
  const scope = `${cacheKey}/${selectionVersion}`
  const [retryState, setRetryState] = useState<{ scope: string; count: number }>({ scope: '', count: 0 })
  const attempt = retryState.scope === scope ? retryState.count : 0
  const key = `${scope}/${attempt}`

  const [result, setResult] = useState<SnapshotResult<ModelsResponse>>(() => {
    const cached = enabled ? getCachedInsights<ModelsResponse>(cacheKey) : null
    return cached
      ? { key, data: cached.data, failed: false, error: null }
      : { key: '', data: null, failed: false, error: null }
  })

  // 命中 60s 内存缓存时同步对齐状态，切换粒度或指标实现零闪烁直出。
  const canUseCache = enabled && attempt === 0
  if (canUseCache && result.key !== key) {
    const cached = getCachedInsights<ModelsResponse>(cacheKey)
    if (cached) {
      setResult({ key, data: cached.data, failed: false, error: null })
    }
  }

  useEffect(() => {
    if (!enabled) return
    const cached = canUseCache ? getCachedInsights<ModelsResponse>(cacheKey) : null
    if (cached?.fresh) return

    const controller = new AbortController()
    let active = true
    const inFlight = canUseCache ? joinInFlightInsights<ModelsResponse>(cacheKey, controller.signal) : null
    const request = inFlight ?? fetchInsightsModels({ granularity, rankBy, top: 10 }, controller.signal)

    request.then((data) => {
      if (!active) return
      setResult((prev) => (
        prev.key === key && !prev.failed && isSameModelsSnapshot(prev.data, data)
          ? prev
          : { key, data, failed: false, error: null }
      ))
    }).catch((error: unknown) => {
      if (!active) return
      if (cached) return
      setResult((prev) => ({ key, data: prev.data, failed: true, error }))
    })

    return () => {
      active = false
      controller.abort()
    }
  }, [cacheKey, canUseCache, enabled, granularity, key, rankBy])

  const loading = result.key !== key
  const error = loading || !result.failed
    ? null
    : formatLocalizedError(result.error, (m) => m.insightsErrors.generic, locale)
  const retry = useCallback(() => {
    setRetryState((prev) => (prev.scope === scope ? { scope, count: prev.count + 1 } : { scope, count: 1 }))
  }, [scope])

  return { data: result.data, loading, error, retry }
}

type ModelDetailResultState = {
  key: string
  modelKey: string | null
  data: ModelDetailResponse | null
  failed: boolean
  notFound: boolean
  error: unknown
}

function isSameModelDetailSnapshot(a: ModelDetailResponse | null, b: ModelDetailResponse): boolean {
  return Boolean(
    a
    && a.generated_at === b.generated_at
    && a.model === b.model
    && a.granularity === b.granularity,
  )
}

export function useInsightsModelDetail(
  model: string | null,
  granularity: InsightsGranularity,
  enabled = true,
) {
  const { locale } = useI18n()
  const normalizedModel = model ? model.toLowerCase() : null
  const cacheKey = model ? modelDetailCacheKey(model, granularity) : ''
  const scope = cacheKey
  const [retryState, setRetryState] = useState<{ scope: string; count: number }>({ scope: '', count: 0 })
  const attempt = retryState.scope === scope ? retryState.count : 0
  const key = model ? `${scope}/${attempt}` : ''

  const [result, setResult] = useState<ModelDetailResultState>(() => {
    const cached = enabled && model ? getCachedInsights<ModelDetailResponse>(cacheKey) : null
    return cached
      ? { key, modelKey: normalizedModel, data: cached.data, failed: false, notFound: false, error: null }
      : { key: '', modelKey: null, data: null, failed: false, notFound: false, error: null }
  })

  // 命中 60s 内存缓存时同步对齐，弹窗内切换粒度或在 60s 内再次打开同一模型零请求直出。
  const canUseCache = Boolean(enabled && model && attempt === 0)
  if (canUseCache && result.key !== key) {
    const cached = getCachedInsights<ModelDetailResponse>(cacheKey)
    if (cached) {
      setResult({ key, modelKey: normalizedModel, data: cached.data, failed: false, notFound: false, error: null })
    }
  }

  useEffect(() => {
    if (!enabled || !model) return
    const cached = canUseCache ? getCachedInsights<ModelDetailResponse>(cacheKey) : null
    if (cached?.fresh) return

    const controller = new AbortController()
    let active = true
    const inFlight = canUseCache ? joinInFlightInsights<ModelDetailResponse>(cacheKey, controller.signal) : null
    const request = inFlight ?? fetchInsightsModelDetail(model, granularity, controller.signal)

    request.then((data) => {
      if (!active) return
      setResult((prev) => (
        prev.key === key && !prev.failed && !prev.notFound && isSameModelDetailSnapshot(prev.data, data)
          ? prev
          : { key, modelKey: normalizedModel, data, failed: false, notFound: false, error: null }
      ))
    }).catch((error: unknown) => {
      if (!active) return
      if (error instanceof InsightsNotFoundError) {
        setResult({ key, modelKey: normalizedModel, data: null, failed: false, notFound: true, error })
        return
      }
      if (cached) return
      setResult((prev) => ({
        key,
        modelKey: normalizedModel,
        // 同一模型切换粒度失败时保留原快照；切到不同模型时不串用旧模型数据。
        data: prev.modelKey === normalizedModel ? prev.data : null,
        failed: true,
        notFound: false,
        error,
      }))
    })

    return () => {
      active = false
      controller.abort()
    }
  }, [cacheKey, canUseCache, enabled, granularity, key, model, normalizedModel])

  const data = model && result.modelKey === normalizedModel ? result.data : null
  const loading = Boolean(enabled && model && result.key !== key)
  const notFound = Boolean(model && !loading && result.key === key && result.notFound)
  const error = loading || !result.failed || result.key !== key
    ? null
    : formatLocalizedError(result.error, (m) => m.insightsErrors.generic, locale)
  const retry = useCallback(() => {
    if (!scope) return
    setRetryState((prev) => (prev.scope === scope ? { scope, count: prev.count + 1 } : { scope, count: 1 }))
  }, [scope])

  return { data, loading, notFound, error, retry }
}
