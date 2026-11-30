import { afterEach, describe, expect, it, vi } from 'vitest'
import { formatLocalizedError } from '../../i18n'
import { fetchLeaderboard, normalizeGitHubAvatarURL } from '../leaderboards'

const signal = () => new AbortController().signal
const response = (body: string, status = 200) => new Response(body, { status, headers: { 'Content-Type': 'application/json' } })
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

describe('leaderboard request errors', () => {
  it.each(['{"entries":', 'private-proxy-detail'])('hides malformed JSON diagnostics: %s', async (body) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(body)))
    await expect(fetchLeaderboard('usage', 'today', signal())).rejects.toThrow('Invalid leaderboard response. Please retry shortly.')
  })

  it('hides transport diagnostics and supports localized re-formatting', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('private-network-detail')))
    let caught: unknown
    try {
      await fetchLeaderboard('usage', 'today', signal())
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    expect((caught as Error).message).toBe('Unable to reach server. Check your connection and retry.')
    expect(formatLocalizedError(caught, (m) => m.leaderboardErrors.generic, 'zh')).toBe('无法加载榜单，请检查连接后重试。')
  })

  it('preserves the service-unavailable message', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response('{}', 503)))
    await expect(fetchLeaderboard('usage', 'today', signal())).rejects.toThrow('Leaderboard cache is not ready yet. Please retry shortly.')
  })

  it('preserves caller cancellation without starting a request', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const controller = new AbortController()
    controller.abort('selection changed')
    await expect(fetchLeaderboard('usage', 'today', controller.signal)).rejects.toBe('selection changed')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('retains the timeout message when the response body is interrupted', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', vi.fn((_input, init: RequestInit) => Promise.resolve({
      ok: true,
      headers: new Headers({ 'Content-Type': 'application/json' }),
      json: () => new Promise((_resolve, reject) => {
        init.signal!.addEventListener('abort', () => reject(new DOMException('body interrupted', 'AbortError')), { once: true })
      }),
    })))
    const assertion = expect(fetchLeaderboard('usage', 'today', signal())).rejects.toThrow('Leaderboard request timed out. Please retry.')
    await vi.advanceTimersByTimeAsync(8_000)
    await assertion
  })
})

describe('GitHub avatar URL allowlist', () => {
  it('accepts and canonicalizes trusted GitHub avatar URLs', () => {
    expect(normalizeGitHubAvatarURL('https://avatars.githubusercontent.com/u/583231?v=4')).toBe('https://avatars.githubusercontent.com/u/583231?v=4')
    expect(normalizeGitHubAvatarURL('  HTTPS://Avatars.GitHubUserContent.com/u/42?s=128&v=4  ')).toBe('https://avatars.githubusercontent.com/u/42?s=128&v=4')
    expect(normalizeGitHubAvatarURL('https://avatars.githubusercontent.com/in/15368?v=4')).toBe('https://avatars.githubusercontent.com/in/15368?v=4')
    expect(normalizeGitHubAvatarURL('https://avatars.githubusercontent.com/u/1?')).toBe('https://avatars.githubusercontent.com/u/1')
  })

  it.each([
    null,
    undefined,
    '',
    '   ',
    'http://avatars.githubusercontent.com/u/1?v=4',
    'https://avatars.githubusercontent.com:443/u/1?v=4',
    'https://avatars.githubusercontent.com.evil.example/u/1?v=4',
    'https://github.com/octocat.png',
    'https://user@avatars.githubusercontent.com/u/1?v=4',
    'https://avatars.githubusercontent.com/',
    'https://avatars.githubusercontent.com',
    'https://avatars.githubusercontent.com/u//1',
    'https://avatars.githubusercontent.com/u/../1',
    'https://avatars.githubusercontent.com/u/%2e%2e/1',
    'https://avatars.githubusercontent.com/u/1#frag',
    'https://avatars.githubusercontent.com/u/1#',
    'https://avatars.githubusercontent.com/u/1\\evil',
    'https://avatars.githubusercontent.com/u/1?v=4\n',
    'https://avatars.githubusercontent.com/u/1?x=<script>',
    'javascript:alert(1)',
    'data:image/png;base64,AAAA',
    `https://avatars.githubusercontent.com/u/${'1'.repeat(512)}`,
  ])('rejects untrusted or malformed avatar URL: %s', (candidate) => {
    expect(normalizeGitHubAvatarURL(candidate)).toBeNull()
  })

  it('retains valid avatar_url fields and drops entries with invalid avatar_url types', async () => {
    const payload = {
      board: 'usage',
      period: 'today',
      start: '2026-12-31',
      end: '2027-01-01',
      generated_at: '2026-12-31T12:00:00Z',
      entries: [
        { rank: 1, client_id: '1', display_name: 'WithGitHub', avatar_id: '2', avatar_url: 'https://avatars.githubusercontent.com/u/1?v=4', metric: '100' },
        { rank: 2, client_id: '2', display_name: 'FallbackOnly', avatar_id: '1', avatar_url: null, metric: '50' },
        { rank: 3, client_id: '3', display_name: 'Malformed', avatar_id: '1', avatar_url: 123, metric: '10' },
      ],
    }
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(JSON.stringify(payload))))
    const board = await fetchLeaderboard('usage', 'today', signal())
    expect(board.entries).toHaveLength(2)
    expect(board.entries[0].avatar_url).toBe('https://avatars.githubusercontent.com/u/1?v=4')
    expect(board.entries[1].avatar_url).toBeNull()
  })
})
