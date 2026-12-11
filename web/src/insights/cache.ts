import type { InsightsGranularity, InsightsRankBy, InsightsTop } from './api'

// Insights 内存缓存窗口：60s 内直接复用零请求，300s 内支持 stale-while-revalidate 静默校验。
export const INSIGHTS_FRESH_MS = 60_000
export const INSIGHTS_STALE_MS = 300_000
const MAX_CACHED_ENTRIES = 32

interface SnapshotLike {
  generated_at: string
}

interface CachedEntry {
  data: SnapshotLike
  cachedAt: number
}

interface InFlightEntry {
  promise: Promise<SnapshotLike>
  controller: AbortController
  waiters: number
  epoch: number
}

const entries = new Map<string, CachedEntry>()
const inFlight = new Map<string, InFlightEntry>()

let cacheEpoch = 0
let observedFetchRef: typeof globalThis.fetch | undefined =
  typeof globalThis !== 'undefined' ? globalThis.fetch : undefined

// 测试环境在单个用例内切换 stubbed fetch 时自动清空缓存，真实浏览器中 fetch 引用恒定。
function syncFetchScope(): void {
  if (typeof globalThis === 'undefined') return
  if (observedFetchRef !== globalThis.fetch) {
    observedFetchRef = globalThis.fetch
    cacheEpoch += 1
    entries.clear()
    for (const entry of inFlight.values()) {
      entry.controller.abort()
    }
    inFlight.clear()
  }
}

export function getInsightsCacheEpoch(): number {
  syncFetchScope()
  return cacheEpoch
}

export function overviewCacheKey(): string {
  return 'overview'
}

export function modelsCacheKey(
  granularity: InsightsGranularity,
  rankBy: InsightsRankBy,
  top: InsightsTop = 10,
): string {
  return `models/${granularity}/${rankBy}/${top}`
}

export function modelDetailCacheKey(model: string, granularity: InsightsGranularity): string {
  return `model/${model.toLowerCase()}/${granularity}`
}

export function getCachedInsights<T extends SnapshotLike>(
  key: string,
  now = Date.now(),
): { data: T; fresh: boolean } | null {
  syncFetchScope()
  const entry = entries.get(key)
  if (!entry) return null
  const age = now - entry.cachedAt
  if (age > INSIGHTS_STALE_MS) {
    entries.delete(key)
    return null
  }
  return { data: entry.data as T, fresh: age <= INSIGHTS_FRESH_MS }
}

export function setCachedInsights<T extends SnapshotLike>(
  key: string,
  data: T,
  now = Date.now(),
  expectedEpoch?: number,
): void {
  syncFetchScope()
  if (expectedEpoch !== undefined && expectedEpoch !== cacheEpoch) return
  const existing = entries.get(key)
  if (existing) {
    const existingTs = Date.parse(existing.data.generated_at)
    const incomingTs = Date.parse(data.generated_at)
    if (Number.isFinite(existingTs) && Number.isFinite(incomingTs) && incomingTs < existingTs) {
      return
    }
    entries.delete(key)
  }
  entries.set(key, { data, cachedAt: now })
  while (entries.size > MAX_CACHED_ENTRIES) {
    const oldestKey = entries.keys().next().value
    if (oldestKey === undefined) break
    entries.delete(oldestKey)
  }
}

export function invalidateInsightsCache(): void {
  syncFetchScope()
  cacheEpoch += 1
  entries.clear()
  for (const [key, entry] of Array.from(inFlight.entries())) {
    inFlight.delete(key)
    if (entry.waiters === 0) {
      entry.controller.abort()
    }
  }
}

export function clearInsightsCache(): void {
  syncFetchScope()
  cacheEpoch += 1
  entries.clear()
  for (const entry of inFlight.values()) {
    entry.controller.abort()
  }
  inFlight.clear()
}

function createInFlightEntry<T extends SnapshotLike>(
  key: string,
  fetcher: (signal: AbortSignal) => Promise<T>,
): InFlightEntry {
  const controller = new AbortController()
  const requestEpoch = cacheEpoch
  const entry: InFlightEntry = {
    controller,
    waiters: 0,
    epoch: requestEpoch,
    promise: Promise.resolve() as unknown as Promise<SnapshotLike>,
  }
  const promise = fetcher(controller.signal)
    .then((data) => {
      setCachedInsights(key, data, Date.now(), requestEpoch)
      return data
    })
    .finally(() => {
      if (inFlight.get(key) === entry) {
        inFlight.delete(key)
      }
    })
  entry.promise = promise
  inFlight.set(key, entry)
  // 纯后台预取取消或失败时不产生未处理 rejection。
  promise.catch(() => {})
  return entry
}

function attachWaiter<T extends SnapshotLike>(
  key: string,
  entry: InFlightEntry,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason)
  entry.waiters += 1
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      entry.waiters = Math.max(0, entry.waiters - 1)
      if (entry.waiters === 0) {
        entry.controller.abort(signal.reason)
        if (inFlight.get(key) === entry) inFlight.delete(key)
      }
      reject(signal.reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    entry.promise.then(
      (data) => {
        cleanup()
        entry.waiters = Math.max(0, entry.waiters - 1)
        if (!signal.aborted) resolve(data as T)
      },
      (err) => {
        cleanup()
        entry.waiters = Math.max(0, entry.waiters - 1)
        if (!signal.aborted) reject(err)
      },
    )
  })
}

// 参照 leaderboardCache 的中止语义：仅取消当前无人等待（waiters === 0）的纯后台预取。
export function cancelInsightsPrefetch(
  key: string,
  expectedPromise?: Promise<unknown> | null,
): boolean {
  syncFetchScope()
  const entry = inFlight.get(key)
  if (!entry || entry.waiters > 0) return false
  if (expectedPromise !== undefined && entry.promise !== expectedPromise) return false
  inFlight.delete(key)
  entry.controller.abort()
  return true
}

export function startInsightsPrefetch<T extends SnapshotLike>(
  key: string,
  fetcher: (signal: AbortSignal) => Promise<T>,
): { promise: Promise<T>; cancel: (() => void) | null } | null {
  syncFetchScope()
  const cached = getCachedInsights<T>(key)
  if (cached?.fresh) return null
  const existing = inFlight.get(key)
  if (existing) {
    return { promise: existing.promise as Promise<T>, cancel: null }
  }
  const entry = createInFlightEntry(key, fetcher)
  return {
    promise: entry.promise as Promise<T>,
    cancel: () => {
      cancelInsightsPrefetch(key, entry.promise)
    },
  }
}

export function prefetchInsightsWith<T extends SnapshotLike>(
  key: string,
  fetcher: (signal: AbortSignal) => Promise<T>,
): Promise<T> | null {
  return startInsightsPrefetch(key, fetcher)?.promise ?? null
}

export function joinInFlightInsights<T extends SnapshotLike>(
  key: string,
  signal: AbortSignal,
): Promise<T> | null {
  syncFetchScope()
  const entry = inFlight.get(key)
  if (!entry) return null
  return attachWaiter<T>(key, entry, signal)
}

export function loadSharedInsightsWith<T extends SnapshotLike>(
  key: string,
  signal: AbortSignal,
  fetcher: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  syncFetchScope()
  if (signal.aborted) return Promise.reject(signal.reason)
  const entry = inFlight.get(key) ?? createInFlightEntry(key, fetcher)
  return attachWaiter<T>(key, entry, signal)
}
