import type { AvatarCatalog, Board, Leaderboard, Period } from './leaderboards'

// 公开榜单缓存与后台预取窗口：15s 内直接命中零请求，120s 内先瞬时渲染再后台静默校验更新。
export const BOARD_FRESH_MS = 15_000
export const BOARD_STALE_MS = 120_000
const MAX_CACHED_BOARDS = 40

type CachedBoardEntry = {
  data: Leaderboard
  cachedAt: number
}

type InFlightEntry = {
  promise: Promise<Leaderboard>
  controller: AbortController
  waiters: number
}

const boardCache = new Map<string, CachedBoardEntry>()
const inFlightPrefetches = new Map<string, InFlightEntry>()

let cachedAvatarCatalog: AvatarCatalog | null = null
let inFlightAvatarCatalog: Promise<AvatarCatalog> | null = null
let observedFetchRef: typeof globalThis.fetch | undefined = typeof globalThis !== 'undefined' ? globalThis.fetch : undefined

// 测试环境在单个用例内多次 stub globalThis.fetch 时自动隔离缓存；真实浏览器中 fetch 引用恒定，零额外开销。
function syncFetchScope(): void {
  if (typeof globalThis === 'undefined') return
  if (observedFetchRef !== globalThis.fetch) {
    observedFetchRef = globalThis.fetch
    boardCache.clear()
    for (const entry of inFlightPrefetches.values()) {
      entry.controller.abort()
    }
    inFlightPrefetches.clear()
    cachedAvatarCatalog = null
    inFlightAvatarCatalog = null
  }
}

export function leaderboardCacheKey(board: Board, period: Period): string {
  return `${board}/${period}`
}

export function getCachedLeaderboard(
  board: Board,
  period: Period,
  now = Date.now(),
): { data: Leaderboard; fresh: boolean } | null {
  syncFetchScope()
  const key = leaderboardCacheKey(board, period)
  const entry = boardCache.get(key)
  if (!entry) return null
  const age = now - entry.cachedAt
  if (age > BOARD_STALE_MS) {
    boardCache.delete(key)
    return null
  }
  return { data: entry.data, fresh: age <= BOARD_FRESH_MS }
}

export function setCachedLeaderboard(data: Leaderboard, now = Date.now()): void {
  syncFetchScope()
  const key = leaderboardCacheKey(data.board, data.period)
  if (boardCache.has(key)) boardCache.delete(key)
  boardCache.set(key, { data, cachedAt: now })
  while (boardCache.size > MAX_CACHED_BOARDS) {
    const oldestKey = boardCache.keys().next().value
    if (oldestKey === undefined) break
    boardCache.delete(oldestKey)
  }
}

export function isSameLeaderboardSnapshot(a: Leaderboard | null, b: Leaderboard): boolean {
  if (!a) return false
  if (
    a.board !== b.board
    || a.period !== b.period
    || a.start !== b.start
    || a.end !== b.end
    || a.generated_at !== b.generated_at
    || a.entries.length !== b.entries.length
  ) {
    return false
  }
  for (let i = 0; i < a.entries.length; i++) {
    const left = a.entries[i]
    const right = b.entries[i]
    if (
      left.rank !== right.rank
      || left.client_id !== right.client_id
      || left.display_name !== right.display_name
      || left.avatar_id !== right.avatar_id
      || left.avatar_url !== right.avatar_url
      || left.metric !== right.metric
    ) {
      return false
    }
  }
  return true
}

export function invalidateLeaderboardCache(): void {
  boardCache.clear()
  for (const entry of inFlightPrefetches.values()) {
    entry.controller.abort()
  }
  inFlightPrefetches.clear()
}

export function clearLeaderboardCache(): void {
  invalidateLeaderboardCache()
  cachedAvatarCatalog = null
  inFlightAvatarCatalog = null
}

export function getCachedAvatarCatalog(): AvatarCatalog | null {
  syncFetchScope()
  return cachedAvatarCatalog
}

export function setCachedAvatarCatalog(catalog: AvatarCatalog): void {
  syncFetchScope()
  cachedAvatarCatalog = catalog
}

export function loadSharedAvatarCatalog(
  loader: (signal: AbortSignal) => Promise<AvatarCatalog>,
  signal: AbortSignal,
): Promise<AvatarCatalog> {
  syncFetchScope()
  if (cachedAvatarCatalog) return Promise.resolve(cachedAvatarCatalog)
  if (signal.aborted) return Promise.reject(signal.reason)
  if (!inFlightAvatarCatalog) {
    const controller = new AbortController()
    const promise = loader(controller.signal)
      .then((catalog) => {
        cachedAvatarCatalog = catalog
        return catalog
      })
      .finally(() => {
        if (inFlightAvatarCatalog === promise) inFlightAvatarCatalog = null
      })
    inFlightAvatarCatalog = promise
  }
  const activePromise = inFlightAvatarCatalog
  return new Promise<AvatarCatalog>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    activePromise.then(
      (catalog) => {
        signal.removeEventListener('abort', onAbort)
        if (!signal.aborted) resolve(catalog)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        if (!signal.aborted) reject(err)
      },
    )
  })
}

// 悬停或空闲预取：自动去重并在所有等待方取消时中止底层请求，避免浪费带宽。
export function prefetchLeaderboardWith(
  board: Board,
  period: Period,
  fetcher: (board: Board, period: Period, signal: AbortSignal) => Promise<Leaderboard>,
): Promise<Leaderboard> | null {
  syncFetchScope()
  const cached = getCachedLeaderboard(board, period)
  if (cached?.fresh) return null
  const key = leaderboardCacheKey(board, period)
  const existing = inFlightPrefetches.get(key)
  if (existing) return existing.promise
  const controller = new AbortController()
  const entry: InFlightEntry = {
    controller,
    waiters: 0,
    promise: Promise.resolve() as unknown as Promise<Leaderboard>,
  }
  const promise = fetcher(board, period, controller.signal)
    .then((data) => {
      setCachedLeaderboard(data)
      return data
    })
    .finally(() => {
      if (inFlightPrefetches.get(key) === entry) {
        inFlightPrefetches.delete(key)
      }
    })
  entry.promise = promise
  inFlightPrefetches.set(key, entry)
  // 静默吞掉后台预取的取消/网络异常，避免未捕获 Promise rejection。
  promise.catch(() => {})
  return promise
}

// 如果目标榜单已有在途预取，直接复用该请求并绑定调用方的 AbortSignal。
export function joinInFlightPrefetch(
  board: Board,
  period: Period,
  signal: AbortSignal,
): Promise<Leaderboard> | null {
  syncFetchScope()
  const key = leaderboardCacheKey(board, period)
  const entry = inFlightPrefetches.get(key)
  if (!entry) return null
  if (signal.aborted) return Promise.reject(signal.reason)
  entry.waiters += 1
  return new Promise<Leaderboard>((resolve, reject) => {
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      entry.waiters = Math.max(0, entry.waiters - 1)
      if (entry.waiters === 0) {
        entry.controller.abort(signal.reason)
        if (inFlightPrefetches.get(key) === entry) inFlightPrefetches.delete(key)
      }
      reject(signal.reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    entry.promise.then(
      (data) => {
        cleanup()
        entry.waiters = Math.max(0, entry.waiters - 1)
        if (!signal.aborted) resolve(data)
      },
      (err) => {
        cleanup()
        entry.waiters = Math.max(0, entry.waiters - 1)
        if (!signal.aborted) reject(err)
      },
    )
  })
}
