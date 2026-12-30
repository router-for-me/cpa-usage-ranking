import { act, fireEvent, render as rawRender, screen, waitFor, within } from '@testing-library/react'
import { Profiler } from 'react'
import { renderWithSession as render } from './renderWithSession'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import App from '../App'
import { AnimatedMetric, SpotlightCard } from '../components/KineticPrimitives'
import { LOCALE_STORAGE_KEY } from '../i18n'

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const empty = { board: 'usage', period: 'today', start: '2026-12-31', end: '2027-01-01', generated_at: '2026-12-31T12:00:00Z', entries: [] }
const catalog = { default_avatar_id: 1, avatars: [{ avatar_id: 1, path: 'images/001.webp' }] }

afterEach(() => {
  vi.unstubAllGlobals()
  window.history.replaceState({}, '', '/')
})

describe('application shell', () => {
  it.each([
    [{ enabled: false, authenticated: false }, null, null],
    [{ enabled: true, authenticated: false }, 'Sign in', '/admin/login'],
    [{ enabled: true, authenticated: true }, 'Console', '/admin/leaderboards'],
  ])('keeps the public navigation ordered for session %j', async (session, label, href) => {
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => Promise.resolve(json(String(input).includes('/admin/session') ? session : String(input).includes('avatars') ? catalog : empty))))
    render(<App />)
    const navigation = screen.getByRole('navigation', { name: 'Page navigation' })
    if (label) expect(await within(navigation).findByRole('link', { name: label })).toHaveAttribute('href', href)
    else await screen.findByRole('heading', { name: 'Today · Token Usage' })
    expect(within(navigation).getAllByRole('link').map((link) => link.textContent)).toEqual(label ? ['Leaderboards', 'Insights', label] : ['Leaderboards', 'Insights'])
    const leaderboardsLink = within(navigation).getByRole('link', { name: 'Leaderboards' })
    expect(leaderboardsLink).toHaveAttribute('aria-current', 'page')
    expect(leaderboardsLink).toHaveAttribute('href', '#ranking')
    expect(within(navigation).getByRole('link', { name: 'Insights' })).toHaveAttribute('href', '/insights')
    expect(within(navigation).getByRole('link', { name: 'Insights' })).not.toHaveAttribute('aria-current')
    expect(within(navigation).queryByRole('link', { name: /About|关于/ })).not.toBeInTheDocument()
    const languageGroup = screen.getByRole('group', { name: 'Language' })
    expect(navigation.contains(languageGroup)).toBe(false)
    expect(navigation.parentElement).toBe(languageGroup.parentElement)
  })

  it('loads the real empty view in English by default without fabricated counts or filters', async () => {
    const fetcher = vi.fn((input: RequestInfo | URL) => Promise.resolve(json(String(input).includes('avatars') ? catalog : empty)))
    vi.stubGlobal('fetch', fetcher)
    render(<App />)
    expect(document.documentElement.lang).toBe('en')
    expect(screen.getByRole('main')).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Rankings')
    expect(screen.queryByText('每一次调用，都将在这里被看见。')).not.toBeInTheDocument()
    expect(await screen.findByRole('heading', { name: 'Waiting for first usage report' })).toBeVisible()
    expect(screen.getByRole('heading', { name: 'Today · Token Usage' })).toBeVisible()
    expect(fetcher).toHaveBeenCalledWith('/v1/leaderboards/usage/today', expect.anything())
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
    expect(screen.queryByText('参与客户端')).not.toBeInTheDocument()
  })

  it('toggles between English and Chinese in place with exact 5-board bilingual labels and persists to localStorage', async () => {
    const fetcher = vi.fn((input: RequestInfo | URL) => Promise.resolve(json(String(input).includes('avatars') ? catalog : empty)))
    vi.stubGlobal('fetch', fetcher)
    const user = userEvent.setup()
    const { container } = render(<App />)
    expect(await screen.findByRole('heading', { name: 'Today · Token Usage' })).toBeVisible()
    const callsBefore = fetcher.mock.calls.length
    await user.click(screen.getByRole('button', { name: 'Switch language to Chinese' }))
    expect(document.documentElement.lang).toBe('zh-CN')
    expect(window.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('zh')
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('排行榜')
    expect(screen.getByRole('heading', { name: '今日 · Token 用量' })).toBeVisible()
    expect(screen.getByRole('heading', { name: '等待第一份真实数据' })).toBeVisible()
    expect(Array.from(container.querySelectorAll('.board-control button')).map((btn) => btn.textContent)).toEqual([
      'Token 用量',
      '价格',
      '缓存率',
      '稳定',
      '首字延迟',
    ])
    expect(screen.queryByRole('button', { name: /综合总榜|Overall/ })).not.toBeInTheDocument()
    expect(fetcher.mock.calls.length).toBe(callsBefore)
    await user.click(screen.getByRole('button', { name: '切换为英文' }))
    expect(document.documentElement.lang).toBe('en')
    expect(window.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('en')
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Rankings')
    expect(screen.getByRole('heading', { name: 'Today · Token Usage' })).toBeVisible()
  })

  it('offers only the five ordered boards without overall and four periods, defaulting to usage today', async () => {
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('avatars')) return Promise.resolve(json(catalog))
      const [, board, period] = url.match(/leaderboards\/([^/]+)\/([^/]+)/) ?? []
      return Promise.resolve(json({ ...empty, board, period }))
    }))
    const user = userEvent.setup()
    const { container } = render(<App />)
    expect(await screen.findByRole('heading', { name: 'Today · Token Usage' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Token Usage' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Today' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByRole('button', { name: /Overall|综合总榜/ })).not.toBeInTheDocument()
    const boardButtons = Array.from(container.querySelectorAll('.board-control button'))
    expect(boardButtons.map((btn) => btn.getAttribute('data-board-option'))).toEqual(['usage', 'cost', 'cache', 'success', 'ttft'])
    expect(boardButtons.map((btn) => btn.textContent)).toEqual(['Token Usage', 'Total Cost', 'Cache Rate', 'Stability', 'First-Token Latency'])
    for (const name of ['Today', 'Yesterday', 'Weekly', 'Monthly']) expect(screen.getByRole('button', { name })).toBeEnabled()
    expect(screen.queryByRole('button', { name: /Annual|All-time|年度|累计/ })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Total Cost' }))
    expect(await screen.findByRole('heading', { name: 'Today · Total Cost' })).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Stability' }))
    await user.click(screen.getByRole('button', { name: 'Yesterday' }))
    expect(await screen.findByRole('heading', { name: 'Yesterday · Stability' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Yesterday' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('highlights the clicked selection immediately while keeping visible rows until the latest board and period are ready', async () => {
    const pending = new Map<string, { resolve: (response: Response) => void; signal: AbortSignal }>()
    const row = { rank: 1, client_id: '1', display_name: 'Old Usage', avatar_id: '1', metric: '123456' }
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('avatars')) return Promise.resolve(json(catalog))
      if (url.includes('/admin/session')) return Promise.resolve(json({ enabled: false, authenticated: false }))
      if (url.endsWith('/usage/today')) return Promise.resolve(json({ ...empty, entries: [row] }))
      return new Promise<Response>((resolve) => pending.set(url, { resolve, signal: init!.signal as AbortSignal }))
    }))
    const user = userEvent.setup()
    render(<App />)
    const oldRow = await screen.findByRole('row', { name: /Old Usage/ })
    const oldResult = oldRow.closest('.leaderboard-result')
    await user.click(screen.getByRole('button', { name: 'Total Cost' }))
    await waitFor(() => expect(pending.has('/v1/leaderboards/cost/today')).toBe(true))
    expect(screen.getByRole('heading', { name: 'Today · Token Usage' })).toBeVisible()
    expect(screen.getByRole('columnheader', { name: 'Tokens' })).toBeVisible()
    expect(screen.getByRole('row', { name: /Old Usage/ })).toBe(oldRow)
    expect(oldRow.closest('.leaderboard-result')).toBe(oldResult)
    expect(oldResult).toHaveAttribute('data-board', 'usage')
    expect(screen.getByRole('button', { name: 'Total Cost' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Today' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByText(/Loading|Previous result/)).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Yesterday' }))
    await waitFor(() => expect(pending.has('/v1/leaderboards/cost/yesterday')).toBe(true))
    await user.click(screen.getByRole('button', { name: 'Stability' }))
    await waitFor(() => expect(pending.has('/v1/leaderboards/success/yesterday')).toBe(true))
    expect(pending.get('/v1/leaderboards/cost/today')!.signal.aborted).toBe(true)
    expect(pending.get('/v1/leaderboards/cost/yesterday')!.signal.aborted).toBe(true)
    await act(async () => pending.get('/v1/leaderboards/success/yesterday')!.resolve(json({ ...empty, board: 'success', period: 'yesterday', entries: [{ ...row, display_name: 'New Stability', metric: '78.90' }] })))
    expect(await screen.findByRole('heading', { name: 'Yesterday · Stability' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Stability' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Yesterday' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('columnheader', { name: 'Stability Score' })).toBeVisible()
    expect(screen.getByRole('row', { name: /New Stability/ })).toHaveTextContent('78.90')
    expect(screen.getByRole('row', { name: /New Stability/ }).closest('.leaderboard-result')).toBe(oldResult)
    expect(oldResult).toHaveAttribute('data-board', 'success')
    await act(async () => {
      pending.get('/v1/leaderboards/cost/today')!.resolve(json({ ...empty, board: 'cost', entries: [{ ...row, metric: '1234.56' }] }))
      pending.get('/v1/leaderboards/cost/yesterday')!.resolve(json({ ...empty, board: 'cost', period: 'yesterday', entries: [{ ...row, metric: '1234.56' }] }))
    })
    expect(screen.getByRole('heading', { name: 'Yesterday · Stability' })).toBeVisible()
    expect(screen.getByRole('row', { name: /New Stability/ })).toBeVisible()
  })

  it('stays quiet before the first result and when switching after an initial failure', async () => {
    const pending = new Map<string, (response: Response) => void>()
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('avatars')) return Promise.resolve(json(catalog))
      if (url.includes('/admin/session')) return Promise.resolve(json({ enabled: false, authenticated: false }))
      return new Promise<Response>((resolve) => pending.set(url, resolve))
    }))
    const user = userEvent.setup()
    render(<App />)
    expect(screen.queryByText(/Loading|LOADING/)).not.toBeInTheDocument()
    await waitFor(() => expect(pending.has('/v1/leaderboards/usage/today')).toBe(true))
    await act(async () => pending.get('/v1/leaderboards/usage/today')!(json({}, 503)))
    expect(await screen.findByRole('button', { name: 'Retry leaderboard' })).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Total Cost' }))
    await waitFor(() => expect(pending.has('/v1/leaderboards/cost/today')).toBe(true))
    expect(screen.queryByText(/Loading|LOADING/)).not.toBeInTheDocument()
    expect(screen.queryByRole('table')).not.toBeInTheDocument()
    await act(async () => pending.get('/v1/leaderboards/cost/today')!(json({ ...empty, board: 'cost' })))
    expect(await screen.findByRole('heading', { name: 'Today · Total Cost' })).toBeVisible()
  })

  it('reports a failed switch and bases the next choice on the still-visible result', async () => {
    const fetcher = vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('avatars')) return Promise.resolve(json(catalog))
      if (url.includes('/admin/session')) return Promise.resolve(json({ enabled: false, authenticated: false }))
      if (url.endsWith('/cache/today')) return Promise.resolve(json({}, 503))
      const [, board, period] = url.match(/leaderboards\/([^/]+)\/([^/]+)/) ?? []
      return Promise.resolve(json({ ...empty, board, period }))
    })
    vi.stubGlobal('fetch', fetcher)
    const user = userEvent.setup()
    render(<App />)
    await screen.findByRole('heading', { name: 'Today · Token Usage' })
    await user.click(screen.getByRole('button', { name: 'Cache Rate' }))
    expect(await screen.findByText(/Leaderboard cache is not ready yet/)).toBeVisible()
    expect(screen.getByRole('heading', { name: /Today · Token Usage/ })).toHaveTextContent('Previous result')
    expect(screen.getByRole('button', { name: 'Token Usage' })).toHaveAttribute('aria-pressed', 'true')
    await user.click(screen.getByRole('button', { name: 'Yesterday' }))
    expect(await screen.findByRole('heading', { name: 'Yesterday · Token Usage' })).toBeVisible()
    expect(fetcher).toHaveBeenCalledWith('/v1/leaderboards/usage/yesterday', expect.anything())
  })

  it('renders the left/right split card footer with brand, tagline, license link, and GitHub link', async () => {
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => Promise.resolve(json(String(input).includes('avatars') ? catalog : empty))))
    const user = userEvent.setup()
    render(<App />)
    const footer = screen.getByRole('contentinfo')
    const left = footer.querySelector('.footer-left')!
    const links = footer.querySelector('.footer-links')!
    expect(left).not.toBeNull()
    expect(links).not.toBeNull()
    expect(left.compareDocumentPosition(links) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
    expect(left.querySelector('.footer-brand')).toHaveTextContent(/^© 2026 CPA Usage Ranking$/)
    expect(left.querySelector('img')).toHaveAttribute('src', '/assets/brand/logo.svg')
    expect(left.querySelector('.footer-tagline')).toHaveTextContent(/^Community AI Leaderboard$/)
    const license = within(links as HTMLElement).getByRole('link', { name: 'License' })
    expect(license).toHaveClass('footer-license')
    expect(license).toHaveAttribute('href', 'https://github.com/router-for-me/cpa-usage-ranking/blob/main/LICENSE')
    expect(license).toHaveAttribute('target', '_blank')
    expect(license).toHaveAttribute('rel', 'noreferrer')
    const github = within(links as HTMLElement).getByRole('link', { name: 'GitHub repository' })
    expect(github).toHaveClass('footer-github')
    expect(github).toHaveAttribute('href', 'https://github.com/router-for-me/cpa-usage-ranking')
    expect(github).toHaveAttribute('target', '_blank')
    expect(github).toHaveAttribute('rel', 'noreferrer')
    expect(footer.querySelector('p')).not.toBeInTheDocument()
    await screen.findByRole('heading', { name: 'Today · Token Usage' })
    await user.click(screen.getByRole('button', { name: 'Switch language to Chinese' }))
    expect(left.querySelector('.footer-tagline')).toHaveTextContent(/^社区 AI 用量排行$/)
    expect(within(links as HTMLElement).getByRole('link', { name: 'GitHub 仓库' })).toHaveAttribute('href', 'https://github.com/router-for-me/cpa-usage-ranking')
  })

  it('shows only the leaderboard without an introduction or health check', async () => {
    const fetcher = vi.fn((input: RequestInfo | URL) => Promise.resolve(json(String(input).includes('avatars') ? catalog : empty)))
    vi.stubGlobal('fetch', fetcher)
    render(<App />)
    expect(await screen.findByRole('heading', { name: 'Today · Token Usage' })).toBeVisible()
    expect(screen.queryByText('ABOUT THE RANKING')).not.toBeInTheDocument()
    expect(screen.queryByText('LIVE CONNECTION')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Check|检查服务连接/ })).not.toBeInTheDocument()
    expect(fetcher.mock.calls.some(([path]) => String(path) === '/healthz')).toBe(false)
  })

  it('retries a missing avatar catalog when the user switches or retries the leaderboard', async () => {
    let failCatalog = true
    const row = { rank: 1, client_id: '1', display_name: 'Participant A', avatar_id: '1', metric: '12345' }
    const fetcher = vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/admin/session')) return Promise.resolve(json({ enabled: false, authenticated: false }))
      if (url.includes('avatars')) return failCatalog ? Promise.resolve(json({}, 503)) : Promise.resolve(json(catalog))
      const [, board = 'usage', period = 'today'] = url.match(/leaderboards\/([^/]+)\/([^/]+)/) ?? []
      return Promise.resolve(json({ ...empty, board, period, entries: [row] }))
    })
    vi.stubGlobal('fetch', fetcher)
    const user = userEvent.setup()
    render(<App />)
    const cell = await screen.findByRole('cell', { name: 'Participant A' })
    expect(cell.querySelector('img')).toBeNull()
    failCatalog = false
    await user.click(screen.getByRole('button', { name: 'Total Cost' }))
    await waitFor(() => expect(screen.getByRole('cell', { name: 'Participant A' }).querySelector('img')).toHaveAttribute('src', '/avatars/images/001.webp'))
  })

  it('updates shell prism scope immediately on click while keeping sheet data-board matched to loaded data', async () => {
    const pending = new Map<string, (response: Response) => void>()
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/admin/session')) return Promise.resolve(json({ enabled: false, authenticated: false }))
      if (url.includes('avatars')) return Promise.resolve(json(catalog))
      if (url.endsWith('/usage/today')) return Promise.resolve(json(empty))
      return new Promise<Response>((resolve) => pending.set(url, resolve))
    }))
    const user = userEvent.setup()
    const { container } = render(<App />)
    await screen.findByRole('heading', { name: 'Today · Token Usage' })

    const shell = container.querySelector('.app-shell')!
    const aurora = container.querySelector('.aurora-canvas')!
    expect(shell).toHaveAttribute('data-board', 'usage')
    expect(aurora).toHaveAttribute('data-board', 'usage')
    expect(aurora).toHaveAttribute('aria-hidden', 'true')
    expect(container.querySelector('.rail-pulse-card')).toHaveAttribute('aria-hidden', 'true')
    expect(container.querySelector('.leaderboard-result')).toHaveAttribute('data-board', 'usage')
    expect(container.querySelector('.prism-dots')).toHaveAttribute('aria-hidden', 'true')
    expect(container.querySelector('.overview-prism-cluster')).toBeNull()

    const boardButtons = Array.from(container.querySelectorAll('.board-control button'))
    expect(boardButtons.map((btn) => btn.getAttribute('data-board-option'))).toEqual(['usage', 'cost', 'cache', 'success', 'ttft'])
    expect(boardButtons.map((btn) => btn.textContent)).toEqual(['Token Usage', 'Total Cost', 'Cache Rate', 'Stability', 'First-Token Latency'])

    for (const [boardKey, label] of [
      ['cost', 'Total Cost'],
      ['cache', 'Cache Rate'],
      ['success', 'Stability'],
      ['ttft', 'First-Token Latency'],
    ] as const) {
      const previousSheetBoard = container.querySelector('.leaderboard-result')!.getAttribute('data-board')
      await user.click(screen.getByRole('button', { name: label }))
      const url = `/v1/leaderboards/${boardKey}/today`
      await waitFor(() => expect(pending.has(url)).toBe(true))
      expect(shell).toHaveAttribute('data-board', boardKey)
      expect(aurora).toHaveAttribute('data-board', boardKey)
      expect(container.querySelector('.leaderboard-result')).toHaveAttribute('data-board', previousSheetBoard!)
      await act(async () => pending.get(url)!(json({ ...empty, board: boardKey })))
      expect(shell).toHaveAttribute('data-board', boardKey)
      expect(container.querySelector('.leaderboard-result')).toHaveAttribute('data-board', boardKey)
    }
  })

  it('reuses stable podium slot DOM nodes and warm in-memory cache across rapid board switches without Top-1 remounts', async () => {
    const usageBoard = {
      ...empty,
      board: 'usage',
      entries: [
        { rank: 1, client_id: '1', display_name: 'Usage King', avatar_id: '1', metric: '900000' },
        { rank: 2, client_id: '2', display_name: 'Runner Two', avatar_id: '1', metric: '500000' },
        { rank: 3, client_id: '3', display_name: 'Runner Three', avatar_id: '1', metric: '200000' },
      ],
    }
    const costBoard = {
      ...empty,
      board: 'cost',
      entries: [
        { rank: 1, client_id: '9', display_name: 'Cost Queen', avatar_id: '1', metric: '1800.00' },
        { rank: 2, client_id: '1', display_name: 'Usage King', avatar_id: '1', metric: '900.00' },
        { rank: 3, client_id: '2', display_name: 'Runner Two', avatar_id: '1', metric: '450.00' },
      ],
    }
    const fetcher = vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/admin/session')) return Promise.resolve(json({ enabled: false, authenticated: false }))
      if (url.includes('avatars')) return Promise.resolve(json(catalog))
      if (url.includes('/cost/')) return Promise.resolve(json(costBoard))
      return Promise.resolve(json(usageBoard))
    })
    vi.stubGlobal('fetch', fetcher)
    const user = userEvent.setup()
    const { container } = render(<App />)
    await screen.findByRole('button', { name: 'Inspect rank 1 Usage King metrics' })

    const top1CardBefore = container.querySelector('.podium-card--slot-1')!
    const boardFetchesAfterInit = fetcher.mock.calls.filter(([u]) => String(u).includes('/v1/leaderboards/')).length
    expect(boardFetchesAfterInit).toBe(1)

    await user.click(screen.getByRole('button', { name: 'Total Cost' }))
    await screen.findByRole('button', { name: 'Inspect rank 1 Cost Queen metrics' })
    // 切换榜首为不同 client_id 时复用同一槽位 DOM 节点，彻底避免卸载重建导致 Top1 跳动。
    expect(container.querySelector('.podium-card--slot-1')).toBe(top1CardBefore)
    const boardFetchesAfterCost = fetcher.mock.calls.filter(([u]) => String(u).includes('/v1/leaderboards/')).length
    expect(boardFetchesAfterCost).toBe(2)

    // 切回刚访问过的 Token Usage 应直接命中内存缓存，零额外网络请求且同步切换。
    await user.click(screen.getByRole('button', { name: 'Token Usage' }))
    expect(screen.getByRole('heading', { name: 'Today · Token Usage' })).toBeVisible()
    expect(container.querySelector('.podium-card--slot-1')).toBe(top1CardBefore)
    const boardFetchesAfterReturn = fetcher.mock.calls.filter(([u]) => String(u).includes('/v1/leaderboards/')).length
    expect(boardFetchesAfterReturn).toBe(2)
  })

  it('renders stepped podium, filters contenders in place, toggles Bento view, and opens cross-board 5-axis SVG radar inspector', async () => {
    const boardsByKey: Record<string, unknown> = {
      usage: { ...empty, board: 'usage', entries: [{ rank: 1, client_id: '1', display_name: 'Alpha Node', avatar_id: '1', metric: '9007199254740993' }, { rank: 2, client_id: '2', display_name: 'Beta Relay', avatar_id: '1', metric: '2500000' }] },
      cost: { ...empty, board: 'cost', entries: [{ rank: 1, client_id: '1', display_name: 'Alpha Node', avatar_id: '1', metric: '1234.56' }, { rank: 2, client_id: '2', display_name: 'Beta Relay', avatar_id: '1', metric: '617.28' }] },
      cache: { ...empty, board: 'cache', entries: [{ rank: 1, client_id: '1', display_name: 'Alpha Node', avatar_id: '1', metric: '80.00' }, { rank: 2, client_id: '2', display_name: 'Beta Relay', avatar_id: '1', metric: '60.00' }] },
      success: { ...empty, board: 'success', entries: [{ rank: 1, client_id: '1', display_name: 'Alpha Node', avatar_id: '1', metric: '99.80' }, { rank: 2, client_id: '2', display_name: 'Beta Relay', avatar_id: '1', metric: '97.00' }] },
      ttft: { ...empty, board: 'ttft', entries: [{ rank: 1, client_id: '1', display_name: 'Alpha Node', avatar_id: '1', metric: '90.00' }, { rank: 2, client_id: '2', display_name: 'Beta Relay', avatar_id: '1', metric: '140.00' }] },
    }
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/admin/session')) return Promise.resolve(json({ enabled: false, authenticated: false }))
      if (url.includes('avatars')) return Promise.resolve(json(catalog))
      const [, board = 'usage'] = url.match(/leaderboards\/([^/]+)\//) ?? []
      return Promise.resolve(json(boardsByKey[board] ?? boardsByKey.usage))
    }))
    const user = userEvent.setup()
    const { container } = render(<App />)
    await screen.findByRole('region', { name: 'Top 3 podium' })
    expect(container.querySelectorAll('.podium-card')).toHaveLength(2)

    await user.keyboard('/')
    const searchbox = screen.getByRole('searchbox', { name: 'Filter participants by name' })
    expect(searchbox).toHaveFocus()
    await user.type(searchbox, 'Beta')
    expect(screen.queryByRole('region', { name: 'Top 3 podium' })).not.toBeInTheDocument()
    expect(container.querySelectorAll('.leaderboard-group')).toHaveLength(1)
    expect(screen.getByText('Matched 1 of 2')).toBeVisible()
    expect(screen.queryByText('Showing 2')).not.toBeInTheDocument()
    await user.keyboard('{Escape}')
    expect(screen.getByRole('region', { name: 'Top 3 podium' })).toBeVisible()
    expect(screen.getByText('Showing 2')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Bento' }))
    expect(container.querySelectorAll('.bento-contender-card')).toHaveLength(2)
    await user.click(screen.getByRole('button', { name: 'Stream' }))
    expect(container.querySelectorAll('.leaderboard-group')).toHaveLength(2)

    const podiumTrigger = screen.getByRole('button', { name: 'Inspect rank 1 Alpha Node metrics' })
    await user.click(podiumTrigger)
    const inspector = screen.getByRole('dialog', { name: 'Participant metrics inspector' })
    expect(within(inspector).getByRole('button', { name: 'Close metrics inspector' })).toHaveFocus()
    await user.keyboard('/')
    expect(searchbox).not.toHaveFocus()
    expect(await within(inspector).findByRole('img', { name: 'Five-axis performance radar chart' })).toBeVisible()
    expect(within(inspector).getByRole('heading', { name: 'Alpha Node' })).toBeVisible()
    expect(inspector.querySelectorAll('[data-standing-board]')).toHaveLength(5)
    await user.keyboard('{ArrowRight}')
    expect(within(inspector).getByRole('heading', { name: 'Beta Relay' })).toBeVisible()
    // Browser back/forward shortcuts (Alt+ArrowLeft / Meta+ArrowLeft) must not step participants or cancel default.
    const altBack = new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, cancelable: true })
    window.dispatchEvent(altBack)
    expect(altBack.defaultPrevented).toBe(false)
    expect(within(inspector).getByRole('heading', { name: 'Beta Relay' })).toBeVisible()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog', { name: 'Participant metrics inspector' })).not.toBeInTheDocument()
    expect(podiumTrigger).toHaveFocus()

    await user.click(podiumTrigger)
    const reopened = screen.getByRole('dialog', { name: 'Participant metrics inspector' })
    await user.click(reopened)
    expect(screen.queryByRole('dialog', { name: 'Participant metrics inspector' })).not.toBeInTheDocument()
    expect(podiumTrigger).toHaveFocus()
  })

  it('detaches arena global keyboard listeners and inspector when inactive behind admin routes', async () => {
    const row = { rank: 1, client_id: '1', display_name: 'Alpha Node', avatar_id: '1', metric: '5000000' }
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/admin/session')) return Promise.resolve(json({ enabled: false, authenticated: false }))
      if (url.includes('avatars')) return Promise.resolve(json(catalog))
      const [, board = 'usage'] = url.match(/leaderboards\/([^/]+)\//) ?? []
      return Promise.resolve(json({ ...empty, board, entries: [{ ...row, metric: board === 'cost' ? '42.50' : '95.00' }] }))
    }))
    const user = userEvent.setup()
    const { rerender } = render(<App active />)
    await screen.findByRole('region', { name: 'Top 3 podium' })
    await user.click(screen.getByRole('button', { name: 'Inspect rank 1 Alpha Node metrics' }))
    expect(screen.getByRole('dialog', { name: 'Participant metrics inspector' })).toBeVisible()

    rerender(<App active={false} />)
    expect(screen.queryByRole('dialog', { name: 'Participant metrics inspector' })).not.toBeInTheDocument()

    const outsideButton = document.createElement('button')
    document.body.appendChild(outsideButton)
    outsideButton.focus()
    try {
      await user.keyboard('/')
      expect(outsideButton).toHaveFocus()
    } finally {
      outsideButton.remove()
    }

    // Returning from admin routes must not resurrect the previously dismissed inspector.
    rerender(<App active />)
    expect(screen.queryByRole('dialog', { name: 'Participant metrics inspector' })).not.toBeInTheDocument()
  })

  it('does not reopen inspector after the inspected participant vanishes during a board switch', async () => {
    const alpha = { rank: 1, client_id: '1', display_name: 'Alpha Node', avatar_id: '1', metric: '500' }
    const delta = { rank: 2, client_id: '4', display_name: 'Delta Node', avatar_id: '1', metric: '100' }
    let releaseCost!: () => void
    const costGate = new Promise<void>((resolve) => { releaseCost = resolve })
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/admin/session')) return Promise.resolve(json({ enabled: false, authenticated: false }))
      if (url.includes('avatars')) return Promise.resolve(json(catalog))
      const [, board = 'usage'] = url.match(/leaderboards\/([^/]+)\//) ?? []
      if (board === 'cost') {
        return costGate.then(() => json({ ...empty, board: 'cost', entries: [{ ...alpha, metric: '42.00' }] }))
      }
      if (board === 'cache') {
        return Promise.resolve(json({ ...empty, board: 'cache', entries: [{ ...alpha, metric: '90.00' }, { ...delta, metric: '80.00' }] }))
      }
      return Promise.resolve(json({ ...empty, board, entries: [alpha, delta] }))
    }))

    const user = userEvent.setup()
    render(<App active />)
    await screen.findByRole('region', { name: 'Top 3 podium' })

    // Start switching to Cost (pending), then open Delta on the still-visible Usage snapshot.
    await user.click(screen.getByRole('button', { name: /Cost/ }))
    await user.click(screen.getByRole('button', { name: 'Inspect rank 2 Delta Node metrics' }))
    expect(screen.getByRole('dialog', { name: 'Participant metrics inspector' })).toBeVisible()

    // Cost arrives without Delta -> dialog closes and clears inspectedId.
    releaseCost()
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Participant metrics inspector' })).not.toBeInTheDocument()
    })

    // Switching to Cache (which does include Delta) must keep the dialog closed.
    await user.click(screen.getByRole('button', { name: /Cache/ }))
    await screen.findByRole('button', { name: 'Inspect rank 2 Delta Node metrics' })
    expect(screen.queryByRole('dialog', { name: 'Participant metrics inspector' })).not.toBeInTheDocument()
  })

  it('interpolates AnimatedMetric directly in the DOM to the exact formatted value without React re-render storms', () => {
    let now = 100
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => now)
    const frames = new Map<number, FrameRequestCallback>()
    let nextFrameId = 1
    vi.stubGlobal('requestAnimationFrame', vi.fn((cb: FrameRequestCallback) => {
      const id = nextFrameId++
      frames.set(id, cb)
      return id
    }))
    vi.stubGlobal('cancelAnimationFrame', vi.fn((id: number) => {
      frames.delete(id)
    }))
    vi.stubGlobal('matchMedia', vi.fn(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })))
    let emitVisible!: (target: Element) => void
    vi.stubGlobal('IntersectionObserver', class {
      disconnect = vi.fn()
      observe = vi.fn((el: Element) => {
        emitVisible = () => this.callback([{
          target: el,
          isIntersecting: true,
          time: 0,
          rootBounds: null,
          boundingClientRect: el.getBoundingClientRect(),
          intersectionRect: el.getBoundingClientRect(),
          intersectionRatio: 1,
        }], this as unknown as IntersectionObserver)
      })
      private callback: IntersectionObserverCallback
      constructor(callback: IntersectionObserverCallback) {
        this.callback = callback
      }
    })

    const onRender = vi.fn()
    try {
      const view = rawRender(
        <Profiler id="metric" onRender={onRender}>
          <AnimatedMetric value="1000000" kind="count" locale="en" className="podium-score-value" />
        </Profiler>,
      )
      const span = view.container.querySelector('.podium-score-value')!
      expect(span.textContent).toBe('1.00 M')
      act(() => emitVisible(span))

      view.rerender(
        <Profiler id="metric" onRender={onRender}>
          <AnimatedMetric value="3500000" kind="count" locale="en" className="podium-score-value" />
        </Profiler>,
      )
      const rendersAfterPropUpdate = onRender.mock.calls.length
      expect(span.textContent).toBe('1.00 M')
      expect(frames.size).toBe(1)

      const flushFrame = (timestamp: number) => {
        now = timestamp
        const entries = Array.from(frames.entries())
        frames.clear()
        for (const [, cb] of entries) cb(timestamp)
      }

      flushFrame(185)
      expect(span.textContent).not.toBe('1.00 M')
      expect(span.textContent).not.toBe('3.50 M')
      flushFrame(270)
      flushFrame(500)
      expect(span.textContent).toBe('3.50 M')
      expect(frames.size).toBe(0)
      // 整个 rAF 插值过程零 React 重渲染。
      expect(onRender).toHaveBeenCalledTimes(rendersAfterPropUpdate)
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('skips pointer spotlight rAF tracking when prefers-reduced-motion is enabled', () => {
    const rafSpy = vi.fn(() => 1)
    vi.stubGlobal('requestAnimationFrame', rafSpy)
    vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })))

    const { container } = rawRender(<SpotlightCard>Static hover</SpotlightCard>)
    const card = container.firstElementChild as HTMLElement
    fireEvent.pointerEnter(card, { pointerType: 'mouse', clientX: 20, clientY: 30 })
    fireEvent.pointerMove(card, { pointerType: 'mouse', clientX: 40, clientY: 50 })

    expect(rafSpy).not.toHaveBeenCalled()
    expect(card.style.getPropertyValue('--spot-x')).toBe('')
    expect(card.style.getPropertyValue('--spot-y')).toBe('')
  })

  it('hydrates board, period, pagination, and search from / URL query and keeps default / URL clean', async () => {
    window.history.replaceState({}, '', '/?board=cost&period=week&page=2&limit=50&q=Alice')
    const fetcher = vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/admin/session')) return Promise.resolve(json({ enabled: false, authenticated: false }))
      if (url.includes('avatars')) return Promise.resolve(json(catalog))
      const parsed = new URL(url, 'http://localhost')
      const [, board = 'usage', period = 'today'] = parsed.pathname.match(/leaderboards\/([^/]+)\/([^/]+)/) ?? []
      const pageNum = Number(parsed.searchParams.get('page') ?? '1')
      const limitNum = Number(parsed.searchParams.get('limit') ?? '100')
      const qVal = parsed.searchParams.get('q') ?? ''
      const offset = (pageNum - 1) * limitNum
      return Promise.resolve(json({
        ...empty,
        board,
        period,
        total: qVal ? 60 : 180,
        total_participants: 180,
        offset,
        limit: limitNum,
        has_more: offset + 1 < (qVal ? 60 : 180),
        entries: [{ rank: offset + 1, client_id: '51', display_name: qVal ? 'Alice Prime' : 'RankOne', avatar_id: '1', metric: board === 'cost' ? '88.50' : '9999' }],
      }))
    })
    vi.stubGlobal('fetch', fetcher)

    const user = userEvent.setup()
    render(<App />)
    expect(await screen.findByRole('heading', { name: 'Weekly · Total Cost' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Alice Prime' })).toBeVisible()
    expect(fetcher).toHaveBeenCalledWith('/v1/leaderboards/cost/week?page=2&limit=50&q=Alice', expect.anything())
    expect(window.location.search).toBe('?board=cost&period=week&page=2&limit=50&q=Alice')

    // 切回默认榜、默认周期与默认每页 100 条后，URL 回归干净的 `/`（不带多余默认参数）。
    await user.click(screen.getByRole('button', { name: 'Token Usage' }))
    await user.click(screen.getByRole('button', { name: 'Today' }))
    await user.click(screen.getByRole('button', { name: '100' }))
    expect(await screen.findByRole('heading', { name: 'Today · Token Usage' })).toBeVisible()
    await waitFor(() => expect(window.location.search).toBe(''))
    expect(fetcher).toHaveBeenCalledWith('/v1/leaderboards/usage/today', expect.anything())
  })

  it('paginates the retained visible board after a failed board switch instead of targeting the failed board', async () => {
    const fetcher = vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/admin/session')) return Promise.resolve(json({ enabled: false, authenticated: false }))
      if (url.includes('avatars')) return Promise.resolve(json(catalog))
      if (url.includes('/cost/')) return Promise.resolve(json({}, 503))
      const parsed = new URL(url, 'http://localhost')
      const pageNum = Number(parsed.searchParams.get('page') ?? '1')
      return Promise.resolve(json({
        ...empty,
        board: 'usage',
        period: 'today',
        total: 150,
        total_participants: 150,
        offset: (pageNum - 1) * 100,
        limit: 100,
        has_more: pageNum === 1,
        entries: [{ rank: pageNum === 2 ? 101 : 1, client_id: String(pageNum), display_name: pageNum === 2 ? 'PageTwoUsage' : 'PageOneUsage', avatar_id: '1', metric: '5000' }],
      }))
    })
    vi.stubGlobal('fetch', fetcher)

    const user = userEvent.setup()
    render(<App />)
    await screen.findByRole('button', { name: 'PageOneUsage' })

    await user.click(screen.getByRole('button', { name: 'Total Cost' }))
    expect(await screen.findByText(/Leaderboard cache is not ready yet/)).toBeVisible()

    // 在切榜失败仍展示 Token Usage 时点击第 2 页，应请求 usage/today?page=2 而非失败的 cost。
    await user.click(screen.getByRole('button', { name: 'Page 2' }))
    expect(await screen.findByRole('button', { name: 'PageTwoUsage' })).toBeVisible()
    expect(fetcher).toHaveBeenCalledWith('/v1/leaderboards/usage/today?page=2', expect.anything())
    expect(fetcher.mock.calls.some(([u]) => String(u).includes('/cost/today?page=2'))).toBe(false)
  })
})
