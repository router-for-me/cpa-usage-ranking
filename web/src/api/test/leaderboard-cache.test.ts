import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BOARD_FRESH_MS,
  BOARD_STALE_MS,
  clearLeaderboardCache,
  getCachedLeaderboard,
  getCachedParticipantSummary,
  invalidateLeaderboardCache,
  isSameLeaderboardSnapshot,
  joinInFlightPrefetch,
  loadSharedAvatarCatalog,
  loadSharedLeaderboardWith,
  prefetchLeaderboardWith,
  setCachedLeaderboard,
  setCachedParticipantSummary,
} from '../leaderboardCache'
import type { AvatarCatalog, Board, Leaderboard, ParticipantSummary, Period } from '../leaderboards'

function makeBoard(
  board: Board,
  period: Period,
  generatedAt = '2026-12-08T10:00:00Z',
  metric = '100',
): Leaderboard {
  const entry = { rank: 1, client_id: '1', display_name: 'Alpha', avatar_id: '1', metric }
  return {
    board,
    period,
    start: '2026-12-08',
    end: '2026-12-09',
    generated_at: generatedAt,
    total: 1,
    total_participants: 1,
    offset: 0,
    limit: 100,
    has_more: false,
    summary: null,
    top_entries: [entry],
    entries: [entry],
    query: '',
  }
}

afterEach(() => {
  clearLeaderboardCache()
})

describe('leaderboard in-memory SWR cache', () => {
  it('distinguishes fresh, stale-while-revalidate, and expired snapshots', () => {
    const base = 1_000_000
    const board = makeBoard('usage', 'today')
    setCachedLeaderboard(board, base)

    const fresh = getCachedLeaderboard('usage', 'today', base + BOARD_FRESH_MS)
    expect(fresh).toEqual({ data: board, fresh: true })

    const stale = getCachedLeaderboard('usage', 'today', base + BOARD_FRESH_MS + 1)
    expect(stale).toEqual({ data: board, fresh: false })

    const expired = getCachedLeaderboard('usage', 'today', base + BOARD_STALE_MS + 1)
    expect(expired).toBeNull()
  })

  it('compares leaderboard snapshots accurately to skip redundant updates', () => {
    const a = makeBoard('cost', 'today', '2026-12-08T10:00:00Z', '12.34')
    const same = makeBoard('cost', 'today', '2026-12-08T10:00:00Z', '12.34')
    const changed = makeBoard('cost', 'today', '2026-12-08T10:01:00Z', '12.34')
    const metricChanged = makeBoard('cost', 'today', '2026-12-08T10:00:00Z', '99.99')

    expect(isSameLeaderboardSnapshot(a, same)).toBe(true)
    expect(isSameLeaderboardSnapshot(a, changed)).toBe(false)
    expect(isSameLeaderboardSnapshot(a, metricChanged)).toBe(false)
    expect(isSameLeaderboardSnapshot(null, a)).toBe(false)
  })

  it('deduplicates in-flight prefetches and aborts when the only waiter cancels', async () => {
    let capturedSignal!: AbortSignal
    let resolveFetch!: (lb: Leaderboard) => void
    const fetcher = vi.fn((_b: Board, _p: Period, signal: AbortSignal) => {
      capturedSignal = signal
      return new Promise<Leaderboard>((resolve, reject) => {
        resolveFetch = resolve
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    })

    const p1 = prefetchLeaderboardWith('cache', 'today', fetcher)
    const p2 = prefetchLeaderboardWith('cache', 'today', fetcher)
    expect(p1).toBe(p2)
    expect(fetcher).toHaveBeenCalledTimes(1)

    const callerController = new AbortController()
    const joined = joinInFlightPrefetch('cache', 'today', callerController.signal)!
    expect(joined).not.toBeNull()
    callerController.abort('switched away')
    await expect(joined).rejects.toBe('switched away')
    expect(capturedSignal.aborted).toBe(true)

    // Subsequent prefetch starts cleanly and resolves into the cache.
    const next = prefetchLeaderboardWith('cache', 'today', fetcher)!
    expect(fetcher).toHaveBeenCalledTimes(2)
    const result = makeBoard('cache', 'today', '2026-12-08T10:00:00Z', '88.50')
    resolveFetch(result)
    await expect(next).resolves.toEqual(result)
    expect(getCachedLeaderboard('cache', 'today')?.data).toEqual(result)

    invalidateLeaderboardCache()
    expect(getCachedLeaderboard('cache', 'today')).toBeNull()
  })

  it('shares a successful avatar catalog and retries cleanly after failure', async () => {
    const catalog: AvatarCatalog = { defaultPath: '/avatars/images/001.webp', paths: new Map([['1', '/avatars/images/001.webp']]) }
    const failLoader = vi.fn(() => Promise.reject(new Error('offline')))
    await expect(loadSharedAvatarCatalog(failLoader, new AbortController().signal)).rejects.toThrow('offline')

    const okLoader = vi.fn(() => Promise.resolve(catalog))
    const first = await loadSharedAvatarCatalog(okLoader, new AbortController().signal)
    const second = await loadSharedAvatarCatalog(okLoader, new AbortController().signal)
    expect(first).toBe(catalog)
    expect(second).toBe(catalog)
    expect(okLoader).toHaveBeenCalledTimes(1)
  })

  it('prevents older delayed responses from overwriting a newer snapshot in the same UTC window', () => {
    const newer = makeBoard('cost', 'today', '2026-12-08T10:05:00Z', '200.00')
    const older = makeBoard('cost', 'today', '2026-12-08T10:00:00Z', '100.00')
    setCachedLeaderboard(newer)
    setCachedLeaderboard(older)
    expect(getCachedLeaderboard('cost', 'today')?.data).toEqual(newer)
  })

  it('lets active foreground waiters finish across cache invalidation without repopulating stale data', async () => {
    let resolveBg!: (lb: Leaderboard) => void
    let bgSignal!: AbortSignal
    let resolveWaiter!: (lb: Leaderboard) => void
    let waiterSignal!: AbortSignal
    const fetcher = vi.fn((board: Board, _period: Period, signal: AbortSignal) => new Promise<Leaderboard>((resolve, reject) => {
      if (board === 'usage') {
        bgSignal = signal
        resolveBg = resolve
      } else {
        waiterSignal = signal
        resolveWaiter = resolve
      }
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    }))

    // Pure background prefetch (waiters === 0) vs foreground-joined prefetch (waiters === 1).
    prefetchLeaderboardWith('usage', 'today', fetcher)
    prefetchLeaderboardWith('cost', 'today', fetcher)
    const foreground = joinInFlightPrefetch('cost', 'today', new AbortController().signal)!

    invalidateLeaderboardCache()
    expect(bgSignal.aborted).toBe(true)
    expect(waiterSignal.aborted).toBe(false)

    const staleCost = makeBoard('cost', 'today', '2026-12-08T10:00:00Z', '50.00')
    resolveWaiter(staleCost)
    await expect(foreground).resolves.toEqual(staleCost)
    // Pre-invalidation response must not poison the invalidated cache.
    expect(getCachedLeaderboard('cost', 'today')).toBeNull()
    resolveBg(makeBoard('usage', 'today'))
  })

  it('deduplicates shared foreground loads (radar siblings) with idle prefetches', async () => {
    let resolveShared!: (lb: Leaderboard) => void
    const fetcher = vi.fn((_b: Board, _p: Period, signal: AbortSignal) => new Promise<Leaderboard>((resolve, reject) => {
      resolveShared = resolve
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    }))

    const radarReq = loadSharedLeaderboardWith('ttft', 'today', new AbortController().signal, fetcher)
    const idleReq = prefetchLeaderboardWith('ttft', 'today', fetcher)
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(idleReq).not.toBeNull()

    const payload = makeBoard('ttft', 'today', '2026-12-08T10:00:00Z', '90.00')
    resolveShared(payload)
    await expect(radarReq).resolves.toEqual(payload)
    expect(getCachedLeaderboard('ttft', 'today')?.data).toEqual(payload)
  })

  it('isolates cache entries per page, limit, and search query', () => {
    const p1 = makeBoard('usage', 'today', '2026-12-08T10:00:00Z', '500')
    const p2: Leaderboard = { ...makeBoard('usage', 'today', '2026-12-08T10:00:00Z', '200'), offset: 100 }
    const searched: Leaderboard = { ...makeBoard('usage', 'today', '2026-12-08T10:00:00Z', '150'), query: 'alpha' }

    setCachedLeaderboard(p1, 1000, undefined, { page: 1, limit: 100, q: '' }, 'W/"p1"')
    setCachedLeaderboard(p2, 1000, undefined, { page: 2, limit: 100, q: '' }, 'W/"p2"')
    setCachedLeaderboard(searched, 1000, undefined, { page: 1, limit: 100, q: 'Alpha' }, 'W/"q"')

    expect(getCachedLeaderboard('usage', 'today', 1000, { page: 1, limit: 100, q: '' })).toEqual({ data: p1, fresh: true, etag: 'W/"p1"' })
    expect(getCachedLeaderboard('usage', 'today', 1000, { page: 2, limit: 100, q: '' })).toEqual({ data: p2, fresh: true, etag: 'W/"p2"' })
    expect(getCachedLeaderboard('usage', 'today', 1000, { page: 1, limit: 100, q: 'alpha' })).toEqual({ data: searched, fresh: true, etag: 'W/"q"' })
  })

  it('preserves stored ETag when prefetch resolves after fetcher already cached the entry with an ETag', async () => {
    const payload = makeBoard('usage', 'today', '2026-12-08T10:00:00Z', '777')
    const fetcher = vi.fn(async () => {
      setCachedLeaderboard(payload, 2000, undefined, { page: 1, limit: 100, q: '' }, 'W/"keep-etag"')
      return payload
    })
    await prefetchLeaderboardWith('usage', 'today', fetcher, { page: 1, limit: 100, q: '' })
    expect(getCachedLeaderboard('usage', 'today', 2000, { page: 1, limit: 100, q: '' })?.etag).toBe('W/"keep-etag"')
  })

  it('prevents older delayed participant summaries from overwriting a newer snapshot in the same UTC window', () => {
    const makeSummary = (generatedAt: string, rank: number): ParticipantSummary => ({
      period: 'today',
      start: '2026-12-08',
      end: '2026-12-09',
      generated_at: generatedAt,
      participant: { client_id: '42', display_name: 'Alice', avatar_id: '1', reporting_clients: [] },
      standings: { usage: { rank, metric: '1000' }, cost: null, cache: null, success: null, ttft: null },
      board_summaries: { usage: null, cost: null, cache: null, success: null, ttft: null },
      reference_board: 'usage',
      reference_leader: null,
      reference_metrics: null,
    })
    const newer = makeSummary('2026-12-08T10:05:00Z', 3)
    const older = makeSummary('2026-12-08T10:00:00Z', 5)
    setCachedParticipantSummary('usage', 'today', '42', newer, 1000, undefined, 'W/"new"')
    setCachedParticipantSummary('usage', 'today', '42', older, 1001, undefined, 'W/"old"')
    expect(getCachedParticipantSummary('usage', 'today', '42', 1002)).toEqual({ data: newer, fresh: true, etag: 'W/"new"' })
  })
})
