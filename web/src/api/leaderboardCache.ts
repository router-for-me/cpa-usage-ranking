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
  epoch: number
}

const boardCache = new Map<string, CachedBoardEntry>()
const inFlightPrefetches = new Map<string, InFlightEntry>()

let cacheEpoch = 0
let cachedAvatarCatalog: AvatarCatalog | null = null
let inFlightAvatarCatalog: Promise<AvatarCatalog> | null = null
let observedFetchRef: typeof globalThis.fetch | undefined = typeof globalThis !== 'undefined' ? globalThis.fetch : undefined

// 测试环境在单个用例内多次 stub globalThis.fetch 时自动隔离缓存；真实浏览器中 fetch 引用恒定，零额外开销。
function syncFetchScope(): void {
  if (typeof globalThis === 'undefined') return
  if (observedFetchRef !== globalThis.fetch) {
    observedFetchRef = globalThis.fetch
    cacheEpoch += 1
    boardCache.clear()
    for (const entry of inFlightPrefetches.values()) {
      entry.controller.abort()
    }
    inFlightPrefetches.clear()
    cachedAvatarCatalog = null
    inFlightAvatarCatalog = null
  }
}

export function getLeaderboardCacheEpoch(): number {
  syncFetchScope()
  return cacheEpoch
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

export function setCachedLeaderboard(data: Leaderboard, now = Date.now(), expectedEpoch?: number): void {
  syncFetchScope()
  // 忽略在缓存失效前发出的过期响应，避免管理员下榜/手动刷新后旧数据重新污染缓存。
  if (expectedEpoch !== undefined && expectedEpoch !== cacheEpoch) return
  const key = leaderboardCacheKey(data.board, data.period)
  const existing = boardCache.get(key)
  if (
    existing
    && existing.data.start === data.start
    && (existing.data.end ?? null) === (data.end ?? null)
  ) {
    const existingTs = Date.parse(existing.data.generated_at)
    const incomingTs = Date.parse(data.generated_at)
    // 同一 UTC 周期窗口内不让更旧的迟到响应覆盖较新快照。
    if (Number.isFinite(existingTs) && Number.isFinite(incomingTs) && incomingTs < existingTs) {
      return
    }
  }
  if (existing) boardCache.delete(key)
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
  syncFetchScope()
  cacheEpoch += 1
  boardCache.clear()
  for (const [key, entry] of Array.from(inFlightPrefetches.entries())) {
    inFlightPrefetches.delete(key)
    // 仅中止无人等待的纯后台预取；已有前台页面复用的在途请求放行完成（且因 epoch 已推进不会回写过期缓存）。
    if (entry.waiters === 0) {
      entry.controller.abort()
    }
  }
}

export function clearLeaderboardCache(): void {
  syncFetchScope()
  cacheEpoch += 1
  boardCache.clear()
  for (const entry of inFlightPrefetches.values()) {
    entry.controller.abort()
  }
  inFlightPrefetches.clear()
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

function createInFlightEntry(
  board: Board,
  period: Period,
  fetcher: (board: Board, period: Period, signal: AbortSignal) => Promise<Leaderboard>,
): InFlightEntry {
  const key = leaderboardCacheKey(board, period)
  const controller = new AbortController()
  const requestEpoch = cacheEpoch
  const entry: InFlightEntry = {
    controller,
    waiters: 0,
    epoch: requestEpoch,
    promise: Promise.resolve() as unknown as Promise<Leaderboard>,
  }
  const promise = fetcher(board, period, controller.signal)
    .then((data) => {
      setCachedLeaderboard(data, Date.now(), requestEpoch)
      return data
    })
    .finally(() => {
      if (inFlightPrefetches.get(key) === entry) {
        inFlightPrefetches.delete(key)
      }
    })
  entry.promise = promise
  inFlightPrefetches.set(key, entry)
  // 静默吞掉纯后台预取被取消/失败的未捕获异常；有前台等待者时由等待者独立接收 rejection。
  promise.catch(() => {})
  return entry
}

function attachWaiter(key: string, entry: InFlightEntry, signal: AbortSignal): Promise<Leaderboard> {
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
  return createInFlightEntry(board, period, fetcher).promise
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
  return attachWaiter(key, entry, signal)
}

// 前台共享加载（用于雷达分榜等场景）：优先复用在途请求，否则登记到同一张去重表，避免与空闲预取重复拉取。
export function loadSharedLeaderboardWith(
  board: Board,
  period: Period,
  signal: AbortSignal,
  fetcher: (board: Board, period: Period, signal: AbortSignal) => Promise<Leaderboard>,
): Promise<Leaderboard> {
  syncFetchScope()
  if (signal.aborted) return Promise.reject(signal.reason)
  const key = leaderboardCacheKey(board, period)
  const entry = inFlightPrefetches.get(key) ?? createInFlightEntry(board, period, fetcher)
  return attachWaiter(key, entry, signal)
}
