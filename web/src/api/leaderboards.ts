import { LocalizedError } from '../i18n'
import {
  getLeaderboardCacheEpoch,
  loadSharedLeaderboardWith,
  prefetchLeaderboardWith,
  setCachedAvatarCatalog,
  setCachedLeaderboard,
} from './leaderboardCache'

export type Board = 'usage' | 'cost' | 'cache' | 'success' | 'ttft'
export type Period = 'today' | 'yesterday' | 'week' | 'month'
export type Entry = {
  rank: number
  client_id: string
  display_name: string
  avatar_id: string
  avatar_url?: string | null
  reporting_clients?: string[]
  metric: string
}
export type Leaderboard = { board: Board; period: Period; start: string; end: string | null; generated_at: string; entries: Entry[] }
export type AvatarCatalog = { defaultPath: string; paths: Map<string, string> }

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

export async function fetchLeaderboard(board: Board, period: Period, signal: AbortSignal): Promise<Leaderboard> {
  const requestEpoch = getLeaderboardCacheEpoch()
  const controller = new AbortController()
  const cancel = () => controller.abort()
  signal.addEventListener('abort', cancel, { once: true })
  const timer = setTimeout(() => controller.abort(), 8_000)
  try {
    signal.throwIfAborted()
    const response = await fetch(`/v1/leaderboards/${board}/${period}`, { signal: controller.signal, cache: 'no-store', credentials: 'omit', headers: { Accept: 'application/json' } })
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
    const leaderboard: Leaderboard = { board, period, start: data.start, end: data.end, generated_at: data.generated_at, entries }
    setCachedLeaderboard(leaderboard, Date.now(), requestEpoch)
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

export function prefetchLeaderboard(board: Board, period: Period): void {
  void prefetchLeaderboardWith(board, period, fetchLeaderboard)
}

export function fetchSharedLeaderboard(board: Board, period: Period, signal: AbortSignal): Promise<Leaderboard> {
  return loadSharedLeaderboardWith(board, period, signal, fetchLeaderboard)
}
