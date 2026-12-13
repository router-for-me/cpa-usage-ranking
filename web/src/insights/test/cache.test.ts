import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  fetchInsightsModels,
  fetchInsightsOverview,
  type ColumnarMetrics,
  type ModelsResponse,
  type OverviewResponse,
} from '../api'
import {
  INSIGHTS_FRESH_MS,
  INSIGHTS_STALE_MS,
  cancelInsightsPrefetch,
  clearInsightsCache,
  getCachedInsights,
  invalidateInsightsCache,
  joinInFlightInsights,
  modelsCacheKey,
  overviewCacheKey,
  prefetchInsightsWith,
  setCachedInsights,
  startInsightsPrefetch,
} from '../cache'

function emptyColumnar(len: number): ColumnarMetrics {
  const arr = Array.from({ length: len }, () => '0')
  return {
    total_tokens: arr,
    input_tokens: arr,
    output_tokens: arr,
    cache_read_tokens: arr,
    cache_write_tokens: arr,
    reasoning_tokens: arr,
    request_count: arr,
    success_count: arr,
    ttft_sum_ms: Array.from({ length: len }, () => '0.000'),
    ttft_samples: arr,
    latency_sum_ms: Array.from({ length: len }, () => '0.000'),
    latency_samples: arr,
    cost: Array.from({ length: len }, () => '0.00'),
  }
}

function makeOverview(generatedAt = '2026-12-02T12:00:00Z'): OverviewResponse {
  return {
    generated_at: generatedAt,
    today: '2026-12-02',
    data_since: '2026-12-01',
    cost_basis: 'current_catalog',
    starts: ['2026-12-01', '2026-12-02'],
    partial: [false, true],
    final: [false, false],
    days: { ...emptyColumnar(2), model_count: ['1', '1'] },
  }
}

function makeModels(
  granularity: 'day' | 'week' = 'day',
  rankBy: 'tokens' | 'requests' | 'cost' = 'tokens',
  generatedAt = '2026-12-02T12:00:00Z',
): ModelsResponse {
  return {
    generated_at: generatedAt,
    today: '2026-12-02',
    data_since: '2026-12-01',
    cost_basis: 'current_catalog',
    granularity,
    top: '10',
    rank_by: rankBy,
    starts: ['2026-12-01', '2026-12-02'],
    partial: [false, true],
    final: [false, false],
    total: emptyColumnar(2),
    series: [],
    other: null,
    models: [],
  }
}

afterEach(() => {
  clearInsightsCache()
  vi.unstubAllGlobals()
})

describe('insights cache and API client', () => {
  it('reuses cached responses within 60s fresh window, supports stale window, and expires after stale window', () => {
    const base = 1_000_000
    const key = modelsCacheKey('day', 'tokens', 10)
    const sample = makeModels('day', 'tokens')
    setCachedInsights(key, sample, base)

    expect(getCachedInsights<ModelsResponse>(key, base + INSIGHTS_FRESH_MS)).toEqual({
      data: sample,
      fresh: true,
    })
    expect(getCachedInsights<ModelsResponse>(key, base + INSIGHTS_FRESH_MS + 1)).toEqual({
      data: sample,
      fresh: false,
    })
    expect(getCachedInsights<ModelsResponse>(key, base + INSIGHTS_STALE_MS + 1)).toBeNull()
  })

  it('prevents older delayed responses from overwriting a newer snapshot', () => {
    const key = overviewCacheKey()
    const newer = makeOverview('2026-12-02T12:05:00Z')
    const older = makeOverview('2026-12-02T12:00:00Z')
    setCachedInsights(key, newer)
    setCachedInsights(key, older)
    expect(getCachedInsights<OverviewResponse>(key)?.data).toEqual(newer)
  })

  it('deduplicates in-flight prefetches and aborts when the only foreground waiter cancels', async () => {
    const key = modelsCacheKey('week', 'tokens', 10)
    let capturedSignal!: AbortSignal
    let resolveFetch!: (val: ModelsResponse) => void
    const fetcher = vi.fn((signal: AbortSignal) => {
      capturedSignal = signal
      return new Promise<ModelsResponse>((resolve, reject) => {
        resolveFetch = resolve
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    })

    const p1 = prefetchInsightsWith(key, fetcher)
    const p2 = prefetchInsightsWith(key, fetcher)
    expect(p1).toBe(p2)
    expect(fetcher).toHaveBeenCalledTimes(1)

    const waiter = new AbortController()
    const joined = joinInFlightInsights<ModelsResponse>(key, waiter.signal)!
    waiter.abort('navigated away')
    await expect(joined).rejects.toBe('navigated away')
    expect(capturedSignal.aborted).toBe(true)

    const next = prefetchInsightsWith(key, fetcher)!
    expect(fetcher).toHaveBeenCalledTimes(2)
    const payload = makeModels('week', 'tokens')
    resolveFetch(payload)
    await expect(next).resolves.toEqual(payload)
    expect(getCachedInsights<ModelsResponse>(key)?.data).toEqual(payload)

    // 新鲜缓存命中时不再发起重复预取。
    expect(prefetchInsightsWith(key, fetcher)).toBeNull()

    invalidateInsightsCache()
    expect(getCachedInsights<ModelsResponse>(key)).toBeNull()
  })

  it('cancels unawaited prefetches via handle while preserving requests with active waiters', async () => {
    const key = modelsCacheKey('week', 'cost', 10)
    const signals: AbortSignal[] = []
    let resolveSecond!: (val: ModelsResponse) => void
    const fetcher = vi.fn((signal: AbortSignal) => {
      signals.push(signal)
      return new Promise<ModelsResponse>((resolve, reject) => {
        resolveSecond = resolve
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    })

    // 1. 发起预取后若无人等待，调用 cancel 会立即中止底层请求；重复预取不拥有取消句柄。
    const first = startInsightsPrefetch(key, fetcher)!
    expect(first.cancel).not.toBeNull()
    const duplicate = startInsightsPrefetch(key, fetcher)!
    expect(duplicate.promise).toBe(first.promise)
    expect(duplicate.cancel).toBeNull()

    first.cancel!()
    expect(signals[0].aborted).toBe(true)

    // 2. 再次发起预取并有前台调用方 join 后，取消预取不会中止正在被等待的请求。
    const second = startInsightsPrefetch(key, fetcher)!
    const waiter = new AbortController()
    const joined = joinInFlightInsights<ModelsResponse>(key, waiter.signal)!
    expect(cancelInsightsPrefetch(key, second.promise)).toBe(false)
    second.cancel!()
    expect(signals[1].aborted).toBe(false)

    const payload = makeModels('week', 'cost')
    resolveSecond(payload)
    await expect(joined).resolves.toEqual(payload)
  })

  it('fetches overview and models without cache: no-store so browser ETag validation works', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = []
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, init })
      const payload = url.includes('/overview') ? makeOverview() : makeModels('week', 'cost')
      return Promise.resolve(new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ETag: 'W/"abc"' },
      }))
    }))

    const overview = await fetchInsightsOverview(new AbortController().signal)
    const models = await fetchInsightsModels({ granularity: 'week', rankBy: 'cost', top: 10 }, new AbortController().signal)

    expect(overview.today).toBe('2026-12-02')
    expect(models.granularity).toBe('week')
    expect(calls.map((c) => c.url)).toEqual([
      '/v1/insights/overview',
      '/v1/insights/models?granularity=week&top=10&rank_by=cost',
    ])
    for (const call of calls) {
      expect(call.init?.cache).toBeUndefined()
      expect(call.init?.credentials).toBe('omit')
    }
  })
})
