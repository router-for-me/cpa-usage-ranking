import { LocalizedError } from '../i18n'
import {
  getCachedLeaderboard,
  getCachedParticipantSummary,
  getLeaderboardCacheEpoch,
  loadSharedLeaderboardWith,
  normalizeQueryPart,
  prefetchLeaderboardWith,
  setCachedAvatarCatalog,
  setCachedLeaderboard,
  setCachedParticipantSummary,
} from './leaderboardCache'

export type Board = 'usage' | 'cost' | 'cache' | 'success' | 'ttft'
export type Period = 'today' | 'yesterday' | 'week' | 'month'
export type LeaderboardQuery = { page?: number; limit?: number; q?: string }

export type Entry = {
  rank: number
  client_id: string
  display_name: string
  avatar_id: string
  avatar_url?: string | null
  reporting_clients?: string[]
  metric: string
}

export type BoardSummary = {
  total: number
  leader_client_id: string
  leader_metric: string
  min_metric: string
  max_metric: string
  median_metric: string
}

export type Leaderboard = {
  board: Board
  period: Period
  start: string
  end: string | null
  generated_at: string
  total: number
  total_participants: number
  offset: number
  limit: number
  has_more: boolean
  summary: BoardSummary | null
  top_entries: Entry[]
  entries: Entry[]
  query?: string
}

export type ParticipantProfile = {
  client_id: string
  display_name: string
  avatar_id: string
  avatar_url?: string | null
  reporting_clients?: string[]
}

export type ParticipantStanding = {
  rank: number
  metric: string
}

export type ParticipantSummary = {
  period: Period
  start: string
  end: string | null
  generated_at: string
  participant: ParticipantProfile
  standings: Record<Board, ParticipantStanding | null>
  board_summaries: Record<Board, BoardSummary | null>
  reference_board: Board
  reference_leader: ParticipantProfile | null
  reference_metrics: Record<Board, string | null> | null
}

export type AvatarCatalog = { defaultPath: string; paths: Map<string, string> }

const PUBLIC_BOARDS: readonly Board[] = ['usage', 'cost', 'cache', 'success', 'ttft']
const GITHUB_AVATAR_ORIGIN = 'https://avatars.githubusercontent.com'
const MAX_GITHUB_AVATAR_URL_BYTES = 512
const SAFE_AVATAR_SEGMENT = /^[A-Za-z0-9_.-]+$/
const SAFE_AVATAR_QUERY = /^[A-Za-z0-9_.~=&%+-]*$/

type OriginConstructor = {
  from(input: unknown): { isSameOrigin(other: unknown): boolean }
}

const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function isAllowedGitHubAvatarOrigin(parsed: URL): boolean {
  const OriginCtor = (globalThis as { Origin?: OriginConstructor }).Origin
  if (OriginCtor && typeof OriginCtor.from === 'function') {
    try {
      return OriginCtor.from(parsed).isSameOrigin(OriginCtor.from(GITHUB_AVATAR_ORIGIN))
    } catch {
      return false
    }
  }
  return parsed.origin !== 'null' && parsed.origin === GITHUB_AVATAR_ORIGIN
}

// 仅接受 https://avatars.githubusercontent.com/<path>[?<query>]；非法或不可信地址返回 null，由调用方回退到内置头像库。
export function normalizeGitHubAvatarURL(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string' || hasControlChar(raw)) return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_GITHUB_AVATAR_URL_BYTES || /[ \\#]/.test(trimmed)) return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (!isAllowedGitHubAvatarOrigin(parsed)) return null
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'avatars.githubusercontent.com' || parsed.port !== '' || parsed.username !== '' || parsed.password !== '' || parsed.hash !== '') {
    return null
  }
  const afterScheme = trimmed.slice('https://'.length)
  const authorityEnd = afterScheme.search(/[/?]/)
  if (authorityEnd === -1) return null
  if (afterScheme.slice(0, authorityEnd).toLowerCase() !== 'avatars.githubusercontent.com') return null
  const pathAndQuery = afterScheme.slice(authorityEnd)
  const queryStart = pathAndQuery.indexOf('?')
  const rawPath = queryStart === -1 ? pathAndQuery : pathAndQuery.slice(0, queryStart)
  const rawQuery = queryStart === -1 ? '' : pathAndQuery.slice(queryStart + 1)
  if (!rawPath.startsWith('/') || rawPath.length <= 1 || rawPath !== parsed.pathname) return null
  const segments = rawPath.slice(1).split('/')
  if (segments.some((segment) => !segment || segment === '.' || segment === '..' || !SAFE_AVATAR_SEGMENT.test(segment))) return null
  if (!SAFE_AVATAR_QUERY.test(rawQuery)) return null
  const normalized = `${GITHUB_AVATAR_ORIGIN}${rawPath}${rawQuery ? `?${rawQuery}` : ''}`
  return normalized.length <= MAX_GITHUB_AVATAR_URL_BYTES ? normalized : null
}

function hasEntryShape(value: unknown): value is Entry {
  return object(value)
    && typeof value.rank === 'number'
    && typeof value.client_id === 'string'
    && typeof value.display_name === 'string'
    && typeof value.avatar_id === 'string'
    && (value.avatar_url === undefined || value.avatar_url === null || typeof value.avatar_url === 'string')
    && (value.reporting_clients === undefined || (Array.isArray(value.reporting_clients) && value.reporting_clients.every((item) => typeof item === 'string')))
    && typeof value.metric === 'string'
}

function hasBoardSummaryShape(value: unknown): value is BoardSummary {
  return object(value)
    && typeof value.total === 'number'
    && Number.isFinite(value.total)
    && typeof value.leader_client_id === 'string'
    && typeof value.leader_metric === 'string'
    && typeof value.min_metric === 'string'
    && typeof value.max_metric === 'string'
    && typeof value.median_metric === 'string'
}

function hasParticipantProfileShape(value: unknown): value is ParticipantProfile {
  return object(value)
    && typeof value.client_id === 'string'
    && typeof value.display_name === 'string'
    && typeof value.avatar_id === 'string'
    && (value.avatar_url === undefined || value.avatar_url === null || typeof value.avatar_url === 'string')
    && (value.reporting_clients === undefined || (Array.isArray(value.reporting_clients) && value.reporting_clients.every((item) => typeof item === 'string')))
}

function hasParticipantStandingShape(value: unknown): value is ParticipantStanding {
  return object(value)
    && typeof value.rank === 'number'
    && Number.isFinite(value.rank)
    && typeof value.metric === 'string'
}

export function buildLeaderboardURL(board: Board, period: Period, query?: LeaderboardQuery): string {
  const { page, limit, q } = normalizeQueryPart(query)
  const base = `/v1/leaderboards/${board}/${period}`
  if (page === 1 && limit === 100 && q === '') return base
  const params = new URLSearchParams()
  if (page > 1) params.set('page', String(page))
  if (limit !== 100) params.set('limit', String(limit))
  if (q !== '') params.set('q', q)
  const search = params.toString()
  return search ? `${base}?${search}` : base
}

export async function fetchLeaderboard(
  board: Board,
  period: Period,
  signal: AbortSignal,
  query?: LeaderboardQuery,
): Promise<Leaderboard> {
  const requestEpoch = getLeaderboardCacheEpoch()
  const norm = normalizeQueryPart(query)
  const cached = getCachedLeaderboard(board, period, Date.now(), norm)
  const controller = new AbortController()
  const cancel = () => controller.abort()
  signal.addEventListener('abort', cancel, { once: true })
  const timer = setTimeout(() => controller.abort(), 8_000)
  try {
    signal.throwIfAborted()
    const headers: Record<string, string> = { Accept: 'application/json' }
    if (cached?.etag) headers['If-None-Match'] = cached.etag
    const response = await fetch(buildLeaderboardURL(board, period, norm), {
      signal: controller.signal,
      cache: 'no-store',
      credentials: 'omit',
      headers,
    })
    if (response.status === 304 && cached) {
      const refreshedEtag = response.headers.get('ETag') ?? cached.etag
      setCachedLeaderboard(cached.data, Date.now(), requestEpoch, norm, refreshedEtag)
      return cached.data
    }
    if (!response.ok) {
      throw response.status === 503
        ? new LocalizedError((m) => m.leaderboardErrors.notReady)
        : new LocalizedError((m) => m.leaderboardErrors.statusFailed(response.status))
    }
    let data: unknown
    try { data = await response.json() } catch { throw new LocalizedError((m) => m.leaderboardErrors.invalidResponse) }
    if (!object(data) || typeof data.start !== 'string' || (data.end !== null && typeof data.end !== 'string') || typeof data.generated_at !== 'string' || !Array.isArray(data.entries)) {
      throw new LocalizedError((m) => m.leaderboardErrors.invalidResponse)
    }
    const entries = data.entries.filter(hasEntryShape)
    const total = typeof data.total === 'number' && Number.isFinite(data.total) && data.total >= 0 ? Math.floor(data.total) : entries.length
    const totalParticipants = typeof data.total_participants === 'number' && Number.isFinite(data.total_participants) && data.total_participants >= 0
      ? Math.floor(data.total_participants)
      : total
    const offset = typeof data.offset === 'number' && Number.isFinite(data.offset) && data.offset >= 0
      ? Math.floor(data.offset)
      : (norm.page - 1) * norm.limit
    const limit = typeof data.limit === 'number' && Number.isFinite(data.limit) && data.limit >= 1
      ? Math.floor(data.limit)
      : norm.limit
    const hasMore = typeof data.has_more === 'boolean' ? data.has_more : offset + entries.length < total
    const summary = hasBoardSummaryShape(data.summary) ? data.summary : null
    const topEntries = Array.isArray(data.top_entries)
      ? data.top_entries.filter(hasEntryShape)
      : (offset === 0 && norm.q === '' ? entries.slice(0, 3) : [])
    const leaderboard: Leaderboard = {
      board,
      period,
      start: data.start,
      end: data.end,
      generated_at: data.generated_at,
      total,
      total_participants: totalParticipants,
      offset,
      limit,
      has_more: hasMore,
      summary,
      top_entries: topEntries,
      entries,
      query: norm.q,
    }
    const etag = response.headers.get('ETag') ?? undefined
    setCachedLeaderboard(leaderboard, Date.now(), requestEpoch, norm, etag)
    return leaderboard
  } catch (error) {
    if (signal.aborted) throw signal.reason
    if (controller.signal.aborted) throw new LocalizedError((m) => m.leaderboardErrors.timeout)
    if (error instanceof TypeError) throw new LocalizedError((m) => m.leaderboardErrors.network)
    if (error instanceof Error) throw error
    throw new LocalizedError((m) => m.leaderboardErrors.generic)
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
  }
}

export async function fetchParticipantSummary(
  board: Board,
  period: Period,
  clientId: string,
  signal: AbortSignal,
): Promise<ParticipantSummary | null> {
  const requestEpoch = getLeaderboardCacheEpoch()
  const cached = getCachedParticipantSummary(board, period, clientId)
  if (cached?.fresh) return cached.data

  const controller = new AbortController()
  const cancel = () => controller.abort()
  signal.addEventListener('abort', cancel, { once: true })
  const timer = setTimeout(() => controller.abort(), 8_000)
  try {
    signal.throwIfAborted()
    const headers: Record<string, string> = { Accept: 'application/json' }
    if (cached?.etag) headers['If-None-Match'] = cached.etag
    const response = await fetch(`/v1/leaderboards/${board}/${period}/participants/${encodeURIComponent(clientId)}`, {
      signal: controller.signal,
      cache: 'no-store',
      credentials: 'omit',
      headers,
    })
    if (response.status === 304 && cached) {
      const refreshedEtag = response.headers.get('ETag') ?? cached.etag
      setCachedParticipantSummary(board, period, clientId, cached.data, Date.now(), requestEpoch, refreshedEtag)
      return cached.data
    }
    if (response.status === 404) return null
    if (!response.ok) return null
    let raw: unknown
    try { raw = await response.json() } catch { return null }
    if (
      !object(raw)
      || typeof raw.start !== 'string'
      || (raw.end !== null && typeof raw.end !== 'string')
      || typeof raw.generated_at !== 'string'
      || !hasParticipantProfileShape(raw.participant)
      || !object(raw.standings)
      || !object(raw.board_summaries)
    ) {
      return null
    }
    const standings = {} as Record<Board, ParticipantStanding | null>
    const boardSummaries = {} as Record<Board, BoardSummary | null>
    for (const b of PUBLIC_BOARDS) {
      const st = raw.standings[b]
      standings[b] = hasParticipantStandingShape(st) ? st : null
      const bs = raw.board_summaries[b]
      boardSummaries[b] = hasBoardSummaryShape(bs) ? bs : null
    }
    let refMetrics: Record<Board, string | null> | null = null
    if (object(raw.reference_metrics)) {
      refMetrics = {} as Record<Board, string | null>
      for (const b of PUBLIC_BOARDS) {
        const val = raw.reference_metrics[b]
        refMetrics[b] = typeof val === 'string' ? val : null
      }
    }
    const parsed: ParticipantSummary = {
      period,
      start: raw.start,
      end: raw.end,
      generated_at: raw.generated_at,
      participant: raw.participant,
      standings,
      board_summaries: boardSummaries,
      reference_board: board,
      reference_leader: hasParticipantProfileShape(raw.reference_leader) ? raw.reference_leader : null,
      reference_metrics: refMetrics,
    }
    const etag = response.headers.get('ETag') ?? undefined
    setCachedParticipantSummary(board, period, clientId, parsed, Date.now(), requestEpoch, etag)
    return parsed
  } catch {
    if (signal.aborted) throw signal.reason
    return null
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
  }
}

// 头像只能来自同源目录列出的相对资源；缺项使用目录默认项。
export async function fetchAvatarCatalog(signal: AbortSignal): Promise<AvatarCatalog> {
  const response = await fetch('/avatars/catalog.json', { signal, cache: 'no-cache', credentials: 'omit' })
  if (!response.ok) throw new Error('avatar catalog unavailable')
  const value: unknown = await response.json()
  if (!object(value) || !Number.isSafeInteger(value.default_avatar_id) || !Array.isArray(value.avatars)) throw new Error('invalid avatar catalog')
  const paths = new Map<string, string>()
  for (const item of value.avatars) {
    if (!object(item) || !Number.isSafeInteger(item.avatar_id) || typeof item.path !== 'string' || !/^images\/[a-zA-Z0-9_./-]+$/.test(item.path) || item.path.split('/').some((part) => part === '.' || part === '..' || part === '')) continue
    paths.set(String(item.avatar_id), `/avatars/${item.path}`)
  }
  const defaultPath = paths.get(String(value.default_avatar_id))
  if (!defaultPath) throw new Error('invalid default avatar')
  const catalog = { defaultPath, paths }
  setCachedAvatarCatalog(catalog)
  return catalog
}

export function prefetchLeaderboard(board: Board, period: Period, query?: LeaderboardQuery): void {
  void prefetchLeaderboardWith(board, period, fetchLeaderboard, query)
}

export function fetchSharedLeaderboard(
  board: Board,
  period: Period,
  signal: AbortSignal,
  query?: LeaderboardQuery,
): Promise<Leaderboard> {
  return loadSharedLeaderboardWith(board, period, signal, fetchLeaderboard, query)
}
