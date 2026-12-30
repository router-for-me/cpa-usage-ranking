import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { clearLeaderboardCache } from '../../api/leaderboardCache'
import { setLocale } from '../../i18n'
import { LeaderboardPanel } from '../LeaderboardPanel'

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const catalog = { default_avatar_id: 1, avatars: [{ avatar_id: 1, path: 'images/001.webp' }, { avatar_id: 2, path: 'images/002.webp' }, { avatar_id: 3, path: 'https://evil.test/image' }] }
const data = { board: 'usage', period: 'today', start: '2026-12-31', end: '2027-01-01', generated_at: '2026-12-31T12:00:00Z', entries: [{ rank: 1, client_id: '9007199254740993', display_name: '<script>alert(1)</script>', avatar_id: '2', metric: '9007199254740993' }] }
afterEach(() => {
  act(() => setLocale('en'))
  vi.unstubAllGlobals()
})

describe('live leaderboard', () => {
  it('renders compact values without duplicate details, text names and avatar fallback', async () => {
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => Promise.resolve(json(String(input).includes('avatars') ? catalog : data))))
    const { container } = render(<LeaderboardPanel board="usage" period="today" />)
    expect(await screen.findByText('9007.20')).toBeVisible()
    expect(container.querySelector('.metric-number')).toHaveTextContent('9007.20 T')
    expect(container.querySelector('.metric-unit')).toHaveTextContent('T')
    expect(screen.queryByRole('button', { name: /Full Value|完整数值/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('columnheader', { name: /Details|详情/ })).not.toBeInTheDocument()
    expect(screen.queryByText('K 千 · M 百万 · B 十亿')).not.toBeInTheDocument()
    expect(screen.getByText('<script>alert(1)</script>')).toBeVisible()
    expect(container.querySelector('script')).toBeNull()
    const image = await waitFor(() => {
      const found = container.querySelector('.avatar img') as HTMLImageElement | null
      expect(found?.getAttribute('src')).toBe('/avatars/images/002.webp')
      return found!
    })
    fireEvent.error(image)
    const fallback = container.querySelector('.avatar img') as HTMLImageElement | null
    expect(fallback?.getAttribute('src')).toBe('/avatars/images/001.webp')
    fireEvent.error(fallback!)
    expect(container.querySelector('.avatar img')).toBeNull()
    const updated = container.querySelector('.board-updated-time') as HTMLElement
    expect(updated).toBeVisible()
    expect(updated).toHaveAttribute('title', '2026-12-31 12:00:00 UTC')
    expect(updated).toHaveTextContent('Updated Dec 31 at 12:00 UTC')
    expect(updated.querySelector('.sr-only')?.textContent).toBe('Updated 2026-12-31 at 12:00:00 UTC')
  })

  it('prefers the GitHub avatar by default and falls back smoothly to catalog avatars even if catalog loads later', async () => {
    let resolveCatalog!: (response: Response) => void
    const githubData = {
      ...data,
      entries: [{ ...data.entries[0], avatar_id: '2', avatar_url: 'https://avatars.githubusercontent.com/u/42?v=4' }],
    }
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      if (String(input).includes('avatars')) return new Promise<Response>((resolve) => { resolveCatalog = resolve })
      return Promise.resolve(json(githubData))
    }))
    const { container } = render(<LeaderboardPanel board="usage" period="today" />)
    const githubImage = await waitFor(() => {
      const found = container.querySelector('.avatar img') as HTMLImageElement | null
      expect(found?.getAttribute('src')).toBe('https://avatars.githubusercontent.com/u/42?v=4')
      return found!
    })
    expect(githubImage.getAttribute('referrerpolicy')).toBe('no-referrer')
    fireEvent.error(githubImage)
    expect(container.querySelector('.avatar img')).toBeNull()
    act(() => resolveCatalog(json(catalog)))
    const seatFallback = await waitFor(() => {
      const found = container.querySelector('.avatar img') as HTMLImageElement | null
      expect(found?.getAttribute('src')).toBe('/avatars/images/002.webp')
      return found!
    })
    fireEvent.error(seatFallback)
    const defaultFallback = container.querySelector('.avatar img') as HTMLImageElement | null
    expect(defaultFallback?.getAttribute('src')).toBe('/avatars/images/001.webp')
    fireEvent.error(defaultFallback!)
    expect(container.querySelector('.avatar img')).toBeNull()
  })

  it('ignores untrusted avatar_url hosts and uses the built-in avatar catalog instead', async () => {
    const spoofed = {
      ...data,
      entries: [{ ...data.entries[0], avatar_id: '2', avatar_url: 'https://avatars.githubusercontent.com.evil.test/u/42?v=4' }],
    }
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => Promise.resolve(json(String(input).includes('avatars') ? catalog : spoofed))))
    const { container } = render(<LeaderboardPanel board="usage" period="today" />)
    await screen.findByText('9007.20')
    await waitFor(() => expect(container.querySelector('.avatar img')?.getAttribute('src')).toBe('/avatars/images/002.webp'))
  })

  it('uses the catalog default for an unknown avatar and never loads a catalog URL', async () => {
    const unknown = { ...data, entries: [{ ...data.entries[0], avatar_id: '3' }] }
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => Promise.resolve(json(String(input).includes('avatars') ? catalog : unknown))))
    const { container } = render(<LeaderboardPanel board="usage" period="today" />)
    await screen.findByText('9007.20')
    await waitFor(() => expect(container.querySelector('.avatar img')?.getAttribute('src')).toBe('/avatars/images/001.webp'))
  })

  it('cancels superseded requests and never labels old data as the new board', async () => {
    const pending = new Map<string, { resolve: (response: Response) => void; signal: AbortSignal }>()
    const usage = { ...data, board: 'usage', entries: [{ ...data.entries[0], display_name: 'Old Usage', metric: '12345' }] }
    const success = { ...usage, board: 'success', entries: [{ ...usage.entries[0], display_name: 'New Stability', metric: '20.65' }] }
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('avatars')) return Promise.resolve(json(catalog))
      if (url.includes('/usage/')) return Promise.resolve(json(usage))
      return new Promise<Response>((resolve) => pending.set(url, { resolve, signal: init!.signal as AbortSignal }))
    }))
    const view = render(<LeaderboardPanel board="usage" period="today" />)
    expect(await screen.findByText('Old Usage')).toBeVisible()
    view.rerender(<LeaderboardPanel board="cost" period="today" />)
    await waitFor(() => expect(pending.has('/v1/leaderboards/cost/today')).toBe(true))
    expect(screen.getByRole('heading', { name: /Today · Token Usage/ })).toHaveTextContent('Previous result')
    expect(screen.queryByRole('heading', { name: /Today · Total Cost/ })).not.toBeInTheDocument()
    view.rerender(<LeaderboardPanel board="success" period="today" />)
    await waitFor(() => expect(pending.has('/v1/leaderboards/success/today')).toBe(true))
    expect(pending.get('/v1/leaderboards/cost/today')!.signal.aborted).toBe(true)
    pending.get('/v1/leaderboards/success/today')!.resolve(json(success))
    expect(await screen.findByText('New Stability')).toBeVisible()
    pending.get('/v1/leaderboards/cost/today')!.resolve(json({ ...data, board: 'cost', entries: [{ ...data.entries[0], metric: '99.99' }] }))
    await waitFor(() => expect(screen.getByText('New Stability')).toBeVisible())
    expect(screen.queryByText('<script>alert(1)</script>')).not.toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: 'Stability Score' })).toBeVisible()
    expect(screen.getByTitle('20.65 pts')).toHaveTextContent('20.65 pts')
    expect(document.querySelector('.metric-unit')).toHaveTextContent('pts')
  })

  it('shows failure, permits retry, re-translates live errors and points units, and never invents empty results', async () => {
    let calls = 0
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      if (String(input).includes('avatars')) return Promise.resolve(json(catalog))
      calls++
      return Promise.resolve(calls === 1 ? json({}, 503) : json({ ...data, board: 'success', entries: [{ ...data.entries[0], metric: '42.50' }] }))
    }))
    render(<LeaderboardPanel board="success" period="today" />)
    expect(await screen.findByText(/Leaderboard cache is not ready yet/)).toBeVisible()
    expect(screen.queryByText('Waiting for first usage report')).not.toBeInTheDocument()
    act(() => setLocale('zh'))
    expect(await screen.findByText(/榜单缓存尚未就绪/)).toBeVisible()
    expect(screen.getByRole('button', { name: '重试榜单' })).toBeVisible()
    act(() => setLocale('en'))
    await userEvent.setup().click(screen.getByRole('button', { name: 'Retry leaderboard' }))
    expect(await screen.findByTitle('42.50 pts')).toBeVisible()
    act(() => setLocale('zh'))
    expect(await screen.findByTitle('42.50 分')).toBeVisible()
    expect(document.querySelector('.metric-unit')).toHaveTextContent('分')
  })

  it('renders total cost board with formatted USD amounts, exact tooltip, BigInt ratios, and bilingual labels', async () => {
    const costData = {
      ...data,
      board: 'cost',
      entries: [
        { rank: 1, client_id: '1', display_name: 'MegaSpender', avatar_id: '1', metric: '9007199254740994.00' },
        { rank: 2, client_id: '2', display_name: 'HalfSpender', avatar_id: '2', metric: '4503599627370497.00' },
        { rank: 3, client_id: '3', display_name: 'BigSpender', avatar_id: '1', metric: '1234567.89' },
        { rank: 4, client_id: '4', display_name: 'NormalSpender', avatar_id: '2', metric: '1234.56' },
      ],
    }
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => Promise.resolve(json(String(input).includes('avatars') ? catalog : costData))))
    const { container } = render(<LeaderboardPanel board="cost" period="today" />)
    expect(await screen.findByRole('heading', { name: 'Today · Total Cost' })).toBeVisible()
    expect(screen.getByRole('columnheader', { name: 'Total Cost' })).toBeVisible()
    expect(screen.getByTitle('$1,234,567.89 USD')).toHaveTextContent('$1,234,567.89')
    expect(screen.getByTitle('$9,007,199,254,740,994.00 USD')).toHaveTextContent('$9,007,199,254,740,994.00')
    expect(screen.getByTitle('$1,234.56 USD')).toHaveTextContent('$1,234.56')
    const costCells = Array.from(container.querySelectorAll<HTMLElement>('td.metric-value'))
    expect(costCells.map((cell) => cell.style.getPropertyValue('--metric-ratio'))).toEqual(['1.000', '0.500', '0.060', '0.060'])
    const normalSpenderRow = screen.getByRole('row', { name: /NormalSpender/ })
    expect(normalSpenderRow.querySelectorAll('.metric-unit')).toHaveLength(0)
    const bigSpenderRow = screen.getByRole('row', { name: /BigSpender/ })
    expect(bigSpenderRow.querySelectorAll('.metric-unit')).toHaveLength(0)
    act(() => setLocale('zh'))
    expect(screen.getByRole('heading', { name: '今日 · 价格' })).toBeVisible()
    expect(screen.getByRole('columnheader', { name: '预估总价' })).toBeVisible()
  })

  it('renders Top-3 medals, BigInt-safe and TTFT-inverted telemetry ratios across boards', async () => {
    const usageBoard = {
      ...data,
      board: 'usage',
      entries: [
        { rank: 1, client_id: '1', display_name: 'Gold', avatar_id: '1', metric: '9007199254740994' },
        { rank: 2, client_id: '2', display_name: 'Silver', avatar_id: '1', metric: '4503599627370497' },
        { rank: 3, client_id: '3', display_name: 'Bronze', avatar_id: '1', metric: '0' },
        { rank: 4, client_id: '4', display_name: 'Fourth', avatar_id: '1', metric: '1' },
      ],
    }
    const ttftBoard = {
      ...data,
      board: 'ttft',
      entries: [
        { rank: 1, client_id: '1', display_name: 'Fastest', avatar_id: '1', metric: '10.00' },
        { rank: 2, client_id: '2', display_name: 'Slowest', avatar_id: '1', metric: '100.00' },
      ],
    }
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('avatars')) return Promise.resolve(json(catalog))
      if (url.includes('/ttft/')) return Promise.resolve(json(ttftBoard))
      return Promise.resolve(json(usageBoard))
    }))

    const view = render(<LeaderboardPanel board="usage" period="today" />)
    await screen.findByText('Gold')
    expect(view.container.querySelector('.leaderboard-result')).toHaveAttribute('data-board', 'usage')
    const badges = Array.from(view.container.querySelectorAll('.rank-number'))
    expect(badges[0]).toHaveClass('rank-leading', 'rank-1')
    expect(badges[1]).toHaveClass('rank-leading', 'rank-2')
    expect(badges[2]).toHaveClass('rank-leading', 'rank-3')
    expect(badges[3]).not.toHaveClass('rank-leading')

    const usageCells = Array.from(view.container.querySelectorAll<HTMLElement>('td.metric-value'))
    expect(usageCells.map((cell) => cell.style.getPropertyValue('--metric-ratio'))).toEqual(['1.000', '0.500', '0', '0.060'])
    expect(view.container.querySelectorAll('.metric-bar[aria-hidden="true"]')).toHaveLength(4)

    view.rerender(<LeaderboardPanel board="ttft" period="today" />)
    await screen.findByText('Fastest')
    expect(view.container.querySelector('.leaderboard-result')).toHaveAttribute('data-board', 'ttft')
    const ttftRatios = Array.from(view.container.querySelectorAll<HTMLElement>('td.metric-value')).map((cell) => Number(cell.style.getPropertyValue('--metric-ratio')))
    expect(ttftRatios[0]).toBe(1)
    expect(ttftRatios[1]).toBeCloseTo(0.18, 2)
    expect(ttftRatios[0]).toBeGreaterThan(ttftRatios[1])
  })

  it('opens Cross-Board 5-Axis SVG Radar inspector from any board and falls back to 3-bar benchmark if sibling fetches fail', async () => {
    const crossBoardFixtures: Record<string, unknown> = {
      usage: { ...data, board: 'usage', entries: [{ rank: 1, client_id: '1', display_name: 'Alpha', avatar_id: '1', metric: '9007199254740994' }, { rank: 2, client_id: '2', display_name: 'Beta', avatar_id: '2', metric: '4503599627370497' }] },
      cost: { ...data, board: 'cost', entries: [{ rank: 1, client_id: '1', display_name: 'Alpha', avatar_id: '1', metric: '2400.50' }, { rank: 2, client_id: '2', display_name: 'Beta', avatar_id: '2', metric: '1200.25' }] },
      cache: { ...data, board: 'cache', entries: [{ rank: 1, client_id: '1', display_name: 'Alpha', avatar_id: '1', metric: '82.50' }] },
      success: { ...data, board: 'success', entries: [{ rank: 1, client_id: '2', display_name: 'Beta', avatar_id: '2', metric: '99.40' }, { rank: 2, client_id: '1', display_name: 'Alpha', avatar_id: '1', metric: '96.10' }] },
      ttft: { ...data, board: 'ttft', entries: [{ rank: 1, client_id: '2', display_name: 'Beta', avatar_id: '2', metric: '85.00' }, { rank: 2, client_id: '1', display_name: 'Alpha', avatar_id: '1', metric: '140.00' }] },
    }
    let failSiblings = false
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('avatars')) return Promise.resolve(json(catalog))
      const [, board = 'cost'] = url.match(/leaderboards\/([^/]+)\//) ?? []
      if (failSiblings && board !== 'cost') return Promise.resolve(json({}, 503))
      return Promise.resolve(json(crossBoardFixtures[board]))
    }))

    const user = userEvent.setup()
    const view = render(<LeaderboardPanel board="cost" period="today" arena />)
    await screen.findByRole('region', { name: 'Top 3 podium' })
    expect(screen.getByText('50.0% of #1')).toBeVisible()

    // Inspect Beta (client_id '2'): ranked on 4 boards, absent on cache.
    const betaTrigger = screen.getByRole('button', { name: 'Inspect rank 2 Beta metrics' })
    expect(betaTrigger.querySelector('.podium-inspect-link')).toHaveTextContent(/^Inspect metrics$/)
    await user.click(betaTrigger)
    const inspector = screen.getByRole('dialog', { name: 'Participant metrics inspector' })
    expect(await within(inspector).findByRole('img', { name: 'Five-axis performance radar chart' })).toBeVisible()
    const standingTiles = Array.from(inspector.querySelectorAll<HTMLElement>('[data-standing-board]'))
    expect(standingTiles.map((el) => el.dataset.standingBoard)).toEqual(['usage', 'cost', 'cache', 'success', 'ttft'])
    expect(within(standingTiles[1]).getByText('#2')).toBeVisible()
    expect(within(standingTiles[1]).getByText('$1,200.25')).toBeVisible()
    expect(within(standingTiles[2]).getByText('Unranked')).toBeVisible()
    expect(within(standingTiles[2]).getByText('—')).toBeVisible()
    expect(within(standingTiles[3]).getByText('#1')).toBeVisible()
    expect(inspector.querySelector('.radar-leader-poly')).not.toBeNull()

    // Reopening inspector with warm sibling cache renders the 5-axis radar immediately with zero extra sibling fetches.
    await user.keyboard('{Escape}')
    const fetchesBeforeReopen = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.length
    await user.click(screen.getByRole('button', { name: 'Inspect rank 1 Alpha metrics' }))
    const reopenedInspector = screen.getByRole('dialog', { name: 'Participant metrics inspector' })
    expect(within(reopenedInspector).getByRole('img', { name: 'Five-axis performance radar chart' })).toBeVisible()
    expect((globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.length).toBe(fetchesBeforeReopen)

    // Fallback check when sibling boards fail to load on a cold cache.
    failSiblings = true
    clearLeaderboardCache()
    view.unmount()
    render(<LeaderboardPanel board="cost" period="today" arena />)
    await screen.findByRole('region', { name: 'Top 3 podium' })
    await user.click(screen.getByRole('button', { name: 'Inspect rank 1 Alpha metrics' }))
    const fallbackInspector = screen.getByRole('dialog', { name: 'Participant metrics inspector' })
    expect(await within(fallbackInspector).findByRole('heading', { name: 'Field Benchmark' })).toBeVisible()
    expect(within(fallbackInspector).queryByRole('img', { name: 'Five-axis performance radar chart' })).not.toBeInTheDocument()
  })

  it('opens the telemetry inspector via keyboard for filtered rank-4 participants in both Stream and Bento views', async () => {
    const fourEntries = {
      ...data,
      entries: [
        { rank: 1, client_id: '1', display_name: 'Alpha', avatar_id: '1', metric: '900' },
        { rank: 2, client_id: '2', display_name: 'Beta', avatar_id: '2', metric: '700' },
        { rank: 3, client_id: '3', display_name: 'Gamma', avatar_id: '1', metric: '300' },
        { rank: 4, client_id: '4', display_name: 'Delta', avatar_id: '2', metric: '100' },
      ],
    }
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('avatars')) return Promise.resolve(json(catalog))
      return Promise.resolve(json(fourEntries))
    }))

    const user = userEvent.setup()
    render(<LeaderboardPanel board="usage" period="today" arena />)
    await screen.findByRole('region', { name: 'Top 3 podium' })

    await user.type(screen.getByRole('searchbox', { name: 'Filter participants by name' }), 'Delta')
    expect(screen.queryByRole('region', { name: 'Top 3 podium' })).not.toBeInTheDocument()

    const streamTrigger = screen.getByRole('button', { name: 'Delta' })
    streamTrigger.focus()
    await user.keyboard('{Enter}')
    const streamDialog = screen.getByRole('dialog', { name: 'Participant metrics inspector' })
    expect(within(streamDialog).getByRole('heading', { name: 'Delta' })).toBeVisible()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog', { name: 'Participant metrics inspector' })).not.toBeInTheDocument()
    expect(streamTrigger).toHaveFocus()

    await user.click(screen.getByRole('button', { name: 'Bento' }))
    const bentoTrigger = screen.getByRole('button', { name: 'Delta' })
    bentoTrigger.focus()
    await user.keyboard('{Enter}')
    expect(within(screen.getByRole('dialog', { name: 'Participant metrics inspector' })).getByRole('heading', { name: 'Delta' })).toBeVisible()
    await user.keyboard('{Escape}')

    // Clicking the button directly must not double-toggle the dialog shut.
    await user.click(bentoTrigger)
    expect(screen.getByRole('dialog', { name: 'Participant metrics inspector' })).toBeVisible()
  })

  it('falls back to single-board benchmark with true even-count median when sibling boards roll into a new UTC window', async () => {
    const dayOneUsage = {
      ...data,
      board: 'usage',
      start: '2026-12-03',
      end: '2026-12-04',
      entries: [
        { rank: 1, client_id: '1', display_name: 'Alpha', avatar_id: '1', metric: '900' },
        { rank: 2, client_id: '2', display_name: 'Beta', avatar_id: '2', metric: '700' },
        { rank: 3, client_id: '3', display_name: 'Gamma', avatar_id: '1', metric: '300' },
        { rank: 4, client_id: '4', display_name: 'Delta', avatar_id: '2', metric: '100' },
      ],
    }
    const user = userEvent.setup()
    // Sibling mismatch on either start alone or end alone must fall back to Field Benchmark.
    for (const siblingWindow of [
      { start: '2026-12-04', end: '2026-12-04' },
      { start: '2026-12-03', end: '2026-12-05' },
    ]) {
      const fetcher = vi.fn((input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('avatars')) return Promise.resolve(json(catalog))
        const [, board = 'usage'] = url.match(/leaderboards\/([^/]+)\//) ?? []
        if (board === 'usage') return Promise.resolve(json(dayOneUsage))
        return Promise.resolve(json({ ...dayOneUsage, board, ...siblingWindow }))
      })
      vi.stubGlobal('fetch', fetcher)

      const view = render(<LeaderboardPanel board="usage" period="today" arena />)
      await screen.findByRole('region', { name: 'Top 3 podium' })
      await user.click(screen.getByRole('button', { name: 'Inspect rank 1 Alpha metrics' }))

      const usageDialog = screen.getByRole('dialog', { name: 'Participant metrics inspector' })
      expect(await within(usageDialog).findByRole('heading', { name: 'Field Benchmark' })).toBeVisible()
      await waitFor(() => {
        const boardCalls = fetcher.mock.calls.filter(([input]) => {
          const url = String(input)
          return url.includes('leaderboards/') && !url.includes('/participants/')
        })
        expect(boardCalls).toHaveLength(5)
      })
      await Promise.resolve()
      expect(within(usageDialog).queryByRole('img', { name: 'Five-axis performance radar chart' })).not.toBeInTheDocument()
      const usageMedianRow = within(usageDialog).getByText('Field Median').closest('.benchmark-row') as HTMLElement
      expect(within(usageMedianRow).getByText('500')).toBeVisible()
      view.unmount()
    }

    // Same UTC window with a newer routine generated_at still keeps the 5-axis radar active.
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('avatars')) return Promise.resolve(json(catalog))
      const [, board = 'usage'] = url.match(/leaderboards\/([^/]+)\//) ?? []
      if (board === 'usage') return Promise.resolve(json(dayOneUsage))
      return Promise.resolve(json({ ...dayOneUsage, board, generated_at: '2026-12-03T12:05:00Z' }))
    }))
    const sameWindowView = render(<LeaderboardPanel board="usage" period="today" arena />)
    await screen.findByRole('region', { name: 'Top 3 podium' })
    await user.click(screen.getByRole('button', { name: 'Inspect rank 1 Alpha metrics' }))
    const sameWindowDialog = screen.getByRole('dialog', { name: 'Participant metrics inspector' })
    expect(await within(sameWindowDialog).findByRole('img', { name: 'Five-axis performance radar chart' })).toBeVisible()
    sameWindowView.unmount()

    // Even-count cost fallback uses exact BigInt cents (half-up).
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('avatars')) return Promise.resolve(json(catalog))
      if (url.includes('leaderboards/cost/')) {
        return Promise.resolve(json({
          ...data,
          board: 'cost',
          entries: [
            { rank: 1, client_id: '1', display_name: 'Alpha', avatar_id: '1', metric: '2400.50' },
            { rank: 2, client_id: '2', display_name: 'Beta', avatar_id: '2', metric: '1200.25' },
          ],
        }))
      }
      return Promise.resolve(json({}, 503))
    }))
    const costView = render(<LeaderboardPanel board="cost" period="today" arena />)
    await screen.findByRole('region', { name: 'Top 3 podium' })
    await user.click(screen.getByRole('button', { name: 'Inspect rank 1 Alpha metrics' }))
    const costDialog = screen.getByRole('dialog', { name: 'Participant metrics inspector' })
    const costMedianRow = within(costDialog).getByText('Field Median').closest('.benchmark-row') as HTMLElement
    expect(within(costMedianRow).getByText('$1,800.38')).toBeVisible()

    // Even-count TTFT fallback averages the two middle durations.
    costView.unmount()
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('avatars')) return Promise.resolve(json(catalog))
      if (url.includes('leaderboards/ttft/')) {
        return Promise.resolve(json({
          ...data,
          board: 'ttft',
          entries: [
            { rank: 1, client_id: '1', display_name: 'Alpha', avatar_id: '1', metric: '100.00' },
            { rank: 2, client_id: '2', display_name: 'Beta', avatar_id: '2', metric: '300.00' },
          ],
        }))
      }
      return Promise.resolve(json({}, 503))
    }))
    render(<LeaderboardPanel board="ttft" period="today" arena />)
    await screen.findByRole('region', { name: 'Top 3 podium' })
    await user.click(screen.getByRole('button', { name: 'Inspect rank 1 Alpha metrics' }))
    const ttftDialog = screen.getByRole('dialog', { name: 'Participant metrics inspector' })
    const ttftMedianRow = within(ttftDialog).getByText('Field Median').closest('.benchmark-row') as HTMLElement
    expect(within(ttftMedianRow).getByText('200 ms')).toBeVisible()
  })

  it('rebinds view-mode sliding indicator resize listener once entries finish loading', async () => {
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      if (String(input).includes('avatars')) return Promise.resolve(json(catalog))
      return Promise.resolve(json(data))
    }))

    const { container } = render(<LeaderboardPanel board="usage" period="today" arena />)
    const streamBtn = await screen.findByRole('button', { name: 'Stream' })
    let width = 60
    Object.defineProperties(streamBtn, {
      offsetLeft: { configurable: true, get: () => 4 },
      offsetTop: { configurable: true, get: () => 4 },
      offsetWidth: { configurable: true, get: () => width },
      offsetHeight: { configurable: true, get: () => 30 },
    })

    const thumb = container.querySelector<HTMLElement>('.view-mode-thumb')!
    // resize 监听在 useEffect 中挂载，可能晚于按钮出现；重试直到监听生效。
    // 不监听属性变化：滑块写入 style 会再次触发回调，宽度错误时会无限循环而不是超时报错。
    await waitFor(() => {
      window.dispatchEvent(new Event('resize'))
      expect(thumb.style.width).toBe('60px')
    }, { mutationObserverOptions: { childList: true, subtree: true } })

    width = 93
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    expect(thumb.style.width).toBe('93px')
  })

  it('computes exact percentile chips for 100-entry boards without floating-point overshoot', async () => {
    const fullBoard = {
      ...data,
      entries: Array.from({ length: 100 }, (_, idx) => ({
        rank: idx + 1,
        client_id: String(idx + 1),
        display_name: `Node ${idx + 1}`,
        avatar_id: '1',
        metric: String(1000 - idx),
      })),
    }
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      if (String(input).includes('avatars')) return Promise.resolve(json(catalog))
      return Promise.resolve(json(fullBoard))
    }))

    const user = userEvent.setup()
    render(<LeaderboardPanel board="usage" period="today" arena />)
    await screen.findByRole('region', { name: 'Top 3 podium' })

    for (const rank of [7, 14, 28]) {
      await user.click(screen.getByRole('button', { name: `Node ${rank}` }))
      const dialog = screen.getByRole('dialog', { name: 'Participant metrics inspector' })
      expect(within(dialog).getByText(`Top ${rank}%`)).toBeVisible()
      await user.keyboard('{Escape}')
    }
  })

  it('excludes the sliding thumb element from ResizeObserver so width transitions stay animated', async () => {
    const observed = new Set<Element>()
    vi.stubGlobal('ResizeObserver', class {
      observe(target: Element) { observed.add(target) }
      unobserve(target: Element) { observed.delete(target) }
      disconnect() { observed.clear() }
    })
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      if (String(input).includes('avatars')) return Promise.resolve(json(catalog))
      return Promise.resolve(json(data))
    }))

    const user = userEvent.setup()
    const { container } = render(<LeaderboardPanel board="usage" period="today" arena />)
    const streamBtn = await screen.findByRole('button', { name: 'Stream' })
    const bentoBtn = screen.getByRole('button', { name: 'Bento' })
    const switchGroup = container.querySelector('.view-mode-switch')!
    const thumb = container.querySelector<HTMLElement>('.view-mode-thumb')!

    // ResizeObserver 与 resize 监听在同一个 useEffect 中注册，可能晚于按钮出现。
    await waitFor(() => {
      expect(observed.has(switchGroup)).toBe(true)
      expect(observed.has(streamBtn)).toBe(true)
      expect(observed.has(bentoBtn)).toBe(true)
    })
    expect(observed.has(thumb)).toBe(false)

    Object.defineProperties(streamBtn, {
      offsetLeft: { configurable: true, get: () => 4 },
      offsetTop: { configurable: true, get: () => 4 },
      offsetWidth: { configurable: true, get: () => 60 },
      offsetHeight: { configurable: true, get: () => 30 },
    })
    Object.defineProperties(bentoBtn, {
      offsetLeft: { configurable: true, get: () => 64 },
      offsetTop: { configurable: true, get: () => 4 },
      offsetWidth: { configurable: true, get: () => 92 },
      offsetHeight: { configurable: true, get: () => 30 },
    })
    act(() => { window.dispatchEvent(new Event('resize')) })
    await user.click(bentoBtn)
    expect(thumb.style.width).toBe('92px')
    expect(thumb.style.transition).not.toBe('none')
  })

  it('restores keyboard focus to the same participant identity after ranks swap while inspector is open and replaces img on avatar change', async () => {
    let swapped = false
    const alpha = { rank: 1, client_id: '1', display_name: 'Alpha', avatar_id: '1', avatar_url: 'https://avatars.githubusercontent.com/u/1?v=4', metric: '900' }
    const beta = { rank: 2, client_id: '2', display_name: 'Beta', avatar_id: '2', avatar_url: 'https://avatars.githubusercontent.com/u/2?v=4', metric: '800' }
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('avatars')) return Promise.resolve(json(catalog))
      const [, board = 'usage'] = url.match(/leaderboards\/([^/]+)\//) ?? []
      const entries = swapped
        ? [{ ...beta, rank: 1, metric: '950' }, { ...alpha, rank: 2, metric: '900' }]
        : [alpha, beta]
      return Promise.resolve(json({
        ...data,
        board,
        generated_at: swapped ? '2026-12-31T12:01:00Z' : '2026-12-31T12:00:00Z',
        entries,
      }))
    }))

    const user = userEvent.setup()
    const view = render(<LeaderboardPanel board="usage" period="today" selectionVersion={0} arena />)
    const alphaListBtn = await screen.findByRole('button', { name: 'Alpha' })
    const initialHeroImg = view.container.querySelector('.podium-card--slot-1 .avatar img')!
    expect(initialHeroImg.getAttribute('src')).toBe('https://avatars.githubusercontent.com/u/1?v=4')

    // Open inspector from Alpha in the list, then swap #1/#2 while open.
    alphaListBtn.focus()
    await user.keyboard('{Enter}')
    const dialog = screen.getByRole('dialog', { name: 'Participant metrics inspector' })
    expect(within(dialog).getByRole('heading', { name: 'Alpha' })).toBeVisible()
    // 顶栏固定在滚动区之外，避免手机端下滚后关闭与切换按钮滚出视口。
    expect(dialog.querySelector('.telemetry-inspector > .inspector-topbar')).not.toBeNull()
    expect(dialog.querySelector('.telemetry-inspector-scroll .inspector-topbar')).toBeNull()

    swapped = true
    clearLeaderboardCache()
    view.rerender(<LeaderboardPanel board="usage" period="today" selectionVersion={1} arena />)
    await waitFor(() => {
      expect(view.container.querySelector('.podium-card--slot-1 .avatar img')?.getAttribute('src')).toBe('https://avatars.githubusercontent.com/u/2?v=4')
      // 表格使用延迟数据，需等它也完成名次互换后再关闭弹窗。
      expect(view.container.querySelector('.leaderboard-body .participant-inspect-btn')?.textContent).toBe('Beta')
    })
    // Changing to a new avatar src replaces the <img> element so the previous user's image never lingers under the new name.
    expect(view.container.querySelector('.podium-card--slot-1 .avatar img')).not.toBe(initialHeroImg)

    // Closing the inspector must focus Alpha (now at rank #2), not the reused slot #1 button (now Beta).
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog', { name: 'Participant metrics inspector' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Alpha' })).toHaveFocus()
    expect(screen.getByRole('button', { name: 'Beta' })).not.toHaveFocus()
  })

  it('rebinds view-mode slider from an empty board and restores focus to the row button after clicking a non-button cell', async () => {
    const observed = new Set<Element>()
    vi.stubGlobal('ResizeObserver', class {
      observe(target: Element) { observed.add(target) }
      unobserve(target: Element) { observed.delete(target) }
      disconnect() { observed.clear() }
    })

    let populated = false
    const alpha = { rank: 1, client_id: '1', display_name: 'Alpha', avatar_id: '1', metric: '900' }
    const beta = { rank: 2, client_id: '2', display_name: 'Beta', avatar_id: '2', metric: '800' }
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('avatars')) return Promise.resolve(json(catalog))
      const [, board = 'usage'] = url.match(/leaderboards\/([^/]+)\//) ?? []
      return Promise.resolve(json({ ...data, board, entries: populated ? [alpha, beta] : [] }))
    }))

    const user = userEvent.setup()
    const view = render(<LeaderboardPanel board="usage" period="today" selectionVersion={0} arena />)
    await screen.findByRole('heading', { name: 'Waiting for first usage report' })
    expect(view.container.querySelector('.view-mode-switch')).toBeNull()

    populated = true
    clearLeaderboardCache()
    view.rerender(<LeaderboardPanel board="cost" period="today" selectionVersion={1} arena />)
    const streamBtn = await screen.findByRole('button', { name: 'Stream' })
    const switchGroup = view.container.querySelector('.view-mode-switch')!
    await waitFor(() => {
      expect(observed.has(switchGroup)).toBe(true)
      expect(observed.has(streamBtn)).toBe(true)
    })

    // Clicking a non-button cell in Beta's row restores focus to Beta's button on Escape.
    const betaRow = screen.getByRole('button', { name: 'Beta' }).closest('tr')!
    await user.click(betaRow.querySelector('.rank-cell') as HTMLElement)
    expect(within(screen.getByRole('dialog', { name: 'Participant metrics inspector' })).getByRole('heading', { name: 'Beta' })).toBeVisible()
    await user.keyboard('{Escape}')
    expect(screen.getByRole('button', { name: 'Beta' })).toHaveFocus()
  })

  it('shows reporting client logos under podium and bento names and beside list names without metric captions', async () => {
    const withClients = {
      ...data,
      entries: [
        { rank: 1, client_id: '1', display_name: 'Alice', avatar_id: '1', reporting_clients: ['cpa-usage-keeper', 'oh-my-cpa'], metric: '9000' },
        { rank: 2, client_id: '2', display_name: 'Bob', avatar_id: '2', reporting_clients: ['easy-cliproxyapi', 'unknown-client'], metric: '7000' },
        { rank: 3, client_id: '3', display_name: 'Carol', avatar_id: '1', reporting_clients: [], metric: '5000' },
      ],
    }
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => Promise.resolve(json(String(input).includes('avatars') ? catalog : withClients))))

    const user = userEvent.setup()
    const { container } = render(<LeaderboardPanel board="usage" period="today" arena />)
    await screen.findByRole('button', { name: 'Alice' })

    // 顶部三张领奖台卡片不再展示指标名（Tokens 等），改为展示对应上报客户端纯图标。
    expect(container.querySelector('.podium-metric-caption')).toBeNull()
    const slot1 = container.querySelector('.podium-card--slot-1')!
    const slot2 = container.querySelector('.podium-card--slot-2')!
    const slot3 = container.querySelector('.podium-card--slot-3')!
    expect(Array.from(slot1.querySelectorAll<HTMLElement>('.podium-name-wrap [data-reporting-client]')).map((el) => el.dataset.reportingClient))
      .toEqual(['keeper', 'oh-my-cpa'])
    expect(Array.from(slot2.querySelectorAll<HTMLElement>('.podium-name-wrap [data-reporting-client]')).map((el) => el.dataset.reportingClient))
      .toEqual(['easy-cliproxyapi'])
    expect(slot3.querySelector('[data-reporting-clients]')).toBeNull()
    expect((slot1 as HTMLElement).style.getPropertyValue('--podium-ratio')).toBe('1.000')
    expect((slot2 as HTMLElement).style.getPropertyValue('--podium-ratio')).toBe('0.777')
    expect((slot3 as HTMLElement).style.getPropertyValue('--podium-ratio')).toBe('0.555')
    expect(slot1.querySelector('.podium-gauge-fill')).not.toBeNull()
    expect(slot2.querySelector('.podium-gauge-fill')).not.toBeNull()
    expect(slot3.querySelector('.podium-gauge-fill')).not.toBeNull()

    // 悬停领奖台图标立即弹出客户端名称提示。
    const podiumEcpa = slot2.querySelector<HTMLElement>('[data-reporting-client="easy-cliproxyapi"]')!
    await user.hover(podiumEcpa)
    expect(screen.getByRole('tooltip')).toHaveTextContent('EasyCLIProxyAPI')
    await user.unhover(podiumEcpa)
    expect(screen.queryByRole('tooltip')).toBeNull()

    // 列表名称旁紧跟客户端图标，不出现“我的排名”之类的标记，悬停显示准确客户端名称。
    const aliceRow = screen.getByRole('button', { name: 'Alice' }).closest('tr')!
    expect(Array.from(aliceRow.querySelectorAll<HTMLElement>('.participant-identity [data-reporting-client]')).map((el) => el.dataset.reportingClient))
      .toEqual(['keeper', 'oh-my-cpa'])
    const rowOmc = aliceRow.querySelector<HTMLElement>('[data-reporting-client="oh-my-cpa"]')!
    await user.hover(rowOmc)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Oh-My-CPA')
    await user.unhover(rowOmc)
    const carolRow = screen.getByRole('button', { name: 'Carol' }).closest('tr')!
    expect(carolRow.querySelector('[data-reporting-clients]')).toBeNull()

    // 切到磁贴视图同样在名称下方展示客户端图标，不再重复展示指标名称。
    await user.click(screen.getByRole('button', { name: 'Bento' }))
    expect(container.querySelector('.bento-metric-label')).toBeNull()
    const bentoCards = Array.from(container.querySelectorAll('.bento-contender-card'))
    expect(Array.from(bentoCards[0].querySelectorAll<HTMLElement>('.bento-card-name-group [data-reporting-client]')).map((el) => el.dataset.reportingClient))
      .toEqual(['keeper', 'oh-my-cpa'])
    expect(Array.from(bentoCards[1].querySelectorAll<HTMLElement>('.bento-card-name-group [data-reporting-client]')).map((el) => el.dataset.reportingClient))
      .toEqual(['easy-cliproxyapi'])
    expect(bentoCards[2].querySelector('[data-reporting-clients]')).toBeNull()
  })

  it('paginates beyond 100 entries, scales progress bars against full-board summary, runs server-side search, and opens O(1) radar for deep ranks', async () => {
    const topEntries = [
      { rank: 1, client_id: '1', display_name: 'RankOne', avatar_id: '1', metric: '10000' },
      { rank: 2, client_id: '2', display_name: 'RankTwo', avatar_id: '1', metric: '8000' },
      { rank: 3, client_id: '3', display_name: 'RankThree', avatar_id: '1', metric: '6000' },
    ]
    const summary = {
      total: 235,
      leader_client_id: '1',
      leader_metric: '10000',
      min_metric: '10',
      max_metric: '10000',
      median_metric: '2000',
    }
    const page1Entries = Array.from({ length: 100 }, (_, i) => ({
      rank: i + 1,
      client_id: String(i + 1),
      display_name: i < 3 ? topEntries[i].display_name : `User-${i + 1}`,
      avatar_id: '1',
      metric: String(10000 - i * 40),
    }))
    const page3Entries = Array.from({ length: 35 }, (_, i) => ({
      rank: 201 + i,
      client_id: String(201 + i),
      display_name: i === 20 ? 'DeepTail-Alpha' : `User-${201 + i}`,
      avatar_id: '2',
      metric: i === 20 ? '2500' : String(2000 - i * 10),
    }))

    const fetcher = vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('avatars')) return Promise.resolve(json(catalog))
      if (url.includes('/participants/221')) {
        return Promise.resolve(json({
          period: 'today',
          start: '2026-12-31',
          end: '2027-01-01',
          generated_at: '2026-12-31T12:00:00Z',
          participant: { client_id: '221', display_name: 'DeepTail-Alpha', avatar_id: '2', reporting_clients: [] },
          standings: {
            usage: { rank: 221, metric: '2500' },
            cost: { rank: 150, metric: '12.50' },
            cache: null,
            success: { rank: 40, metric: '99.10' },
            ttft: { rank: 180, metric: '320.00' },
          },
          board_summaries: {
            usage: summary,
            cost: { total: 200, leader_client_id: '1', leader_metric: '100.00', min_metric: '0.10', max_metric: '100.00', median_metric: '20.00' },
            cache: { total: 200, leader_client_id: '1', leader_metric: '95.00', min_metric: '1.00', max_metric: '95.00', median_metric: '50.00' },
            success: { total: 235, leader_client_id: '1', leader_metric: '99.90', min_metric: '10.00', max_metric: '99.90', median_metric: '90.00' },
            ttft: { total: 230, leader_client_id: '1', leader_metric: '100.00', min_metric: '100.00', max_metric: '900.00', median_metric: '300.00' },
          },
          reference_board: 'usage',
          reference_leader: { client_id: '1', display_name: 'RankOne', avatar_id: '1', reporting_clients: [] },
          reference_metrics: { usage: '10000', cost: '100.00', cache: '95.00', success: '99.90', ttft: '100.00' },
        }))
      }
      const parsed = new URL(url, 'http://localhost')
      const q = parsed.searchParams.get('q') ?? ''
      const pageNum = Number(parsed.searchParams.get('page') ?? '1')
      if (q.toLowerCase().includes('deeptail')) {
        return Promise.resolve(json({
          ...data,
          total: 1,
          total_participants: 235,
          offset: 0,
          limit: 100,
          has_more: false,
          summary,
          top_entries: topEntries,
          entries: [page3Entries[20]],
        }))
      }
      if (pageNum === 3) {
        return Promise.resolve(json({
          ...data,
          total: 235,
          total_participants: 235,
          offset: 200,
          limit: 100,
          has_more: false,
          summary,
          top_entries: topEntries,
          entries: page3Entries,
        }))
      }
      return Promise.resolve(json({
        ...data,
        total: 235,
        total_participants: 235,
        offset: 0,
        limit: 100,
        has_more: true,
        summary,
        top_entries: topEntries,
        entries: page1Entries,
      }))
    })
    vi.stubGlobal('fetch', fetcher)

    const user = userEvent.setup()
    const { container } = render(<LeaderboardPanel board="usage" period="today" arena />)
    expect(await screen.findByText('Showing 1–100 of 235')).toBeVisible()

    // 首屏前 12 行不加 deferred，12 行之后启用 content-visibility 延迟类。
    const rowsPage1 = Array.from(container.querySelectorAll('.leaderboard-row'))
    expect(rowsPage1[0]).not.toHaveClass('leaderboard-row--deferred')
    expect(rowsPage1[11]).not.toHaveClass('leaderboard-row--deferred')
    expect(rowsPage1[12]).toHaveClass('leaderboard-row--deferred')
    // 移动端分页状态文本不带 aria-hidden，屏幕阅读器可读。
    const compactStatus = container.querySelector('.pagination-compact-status')!
    expect(compactStatus).not.toHaveAttribute('aria-hidden')

    // 翻至第 3 页（第 201–235 名）。
    await user.click(screen.getByRole('button', { name: 'Page 3' }))
    expect(await screen.findByText('Showing 201–235 of 235')).toBeVisible()
    expect(screen.queryByRole('region', { name: 'Top 3 podium' })).not.toBeInTheDocument()

    // 第 221 名指标为 2500，相对全榜榜首 10000 的进度条比例应精确为 0.250（而不是相对第 3 页最大值）。
    const deepRow = screen.getByRole('button', { name: 'DeepTail-Alpha' }).closest('tr')!
    const deepMetricCell = deepRow.querySelector<HTMLElement>('td.metric-value')!
    expect(deepMetricCell.style.getPropertyValue('--metric-ratio')).toBe('0.250')

    // 点击第 221 名选手：走 O(1) 单席位汇总接口直接渲染五维雷达与精确全榜 Top 95% 徽标，不拉其余 4 个完整榜！
    const boardCallsBeforeInspect = fetcher.mock.calls.filter(([u]) => !String(u).includes('/participants/') && String(u).includes('/v1/leaderboards/')).length
    await user.click(screen.getByRole('button', { name: 'DeepTail-Alpha' }))
    const dialog = screen.getByRole('dialog', { name: 'Participant metrics inspector' })
    expect(await within(dialog).findByRole('img', { name: 'Five-axis performance radar chart' })).toBeVisible()
    expect(within(dialog).getByText('Top 95%')).toBeVisible()
    const tiles = Array.from(dialog.querySelectorAll<HTMLElement>('[data-standing-board]'))
    expect(within(tiles[0]).getByText('#221')).toBeVisible()
    expect(within(tiles[1]).getByText('#150')).toBeVisible()
    expect(within(tiles[2]).getByText('Unranked')).toBeVisible()
    const boardCallsAfterInspect = fetcher.mock.calls.filter(([u]) => !String(u).includes('/participants/') && String(u).includes('/v1/leaderboards/')).length
    expect(boardCallsAfterInspect).toBe(boardCallsBeforeInspect)
    await user.keyboard('{Escape}')

    // 全榜服务端搜索（按 Enter 立即提交）可命中第 221 名并展示匹配范围。
    const searchbox = screen.getByRole('searchbox', { name: 'Filter participants by name' })
    await user.type(searchbox, 'DeepTail{Enter}')
    expect(await screen.findByText('Matched 1 of 235')).toBeVisible()
    expect(screen.getByRole('button', { name: 'DeepTail-Alpha' })).toBeVisible()
  })

  it('keeps unfiltered ratio baseline without summary and never treats filtered first pages as complete boards', async () => {
    // 1. 兼容旧响应（无 summary）：本地筛选到第 2 名时，其进度条仍按未筛选第 1 名为基准（0.100 而非 1.000）。
    const legacyUsage = {
      ...data,
      board: 'usage',
      entries: [
        { rank: 1, client_id: '1', display_name: 'Alpha', avatar_id: '1', metric: '1000' },
        { rank: 2, client_id: '2', display_name: 'Beta', avatar_id: '2', metric: '100' },
      ],
    }
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => Promise.resolve(json(String(input).includes('avatars') ? catalog : legacyUsage))))
    const user = userEvent.setup()
    const legacyView = render(<LeaderboardPanel board="usage" period="today" arena />)
    await screen.findByRole('button', { name: 'Beta' })
    await user.type(screen.getByRole('searchbox', { name: 'Filter participants by name' }), 'Beta')
    const betaRow = screen.getByRole('button', { name: 'Beta' }).closest('tr')!
    expect(betaRow.querySelector<HTMLElement>('td.metric-value')!.style.getPropertyValue('--metric-ratio')).toBe('0.100')
    legacyView.unmount()

    // 2. 当 4 个同周期兄弟榜均在本地新鲜缓存中，而当前页是仅含 1 人的服务端搜索结果时，
    // 打开详情弹窗仍必须调用单席位汇总接口，不可把单人搜索页误当完整全榜归一化为 1.000。
    clearLeaderboardCache()
    const fullSibling = (board: string, metric1: string, metric2: string) => ({
      ...data,
      board,
      total: 2,
      total_participants: 2,
      offset: 0,
      limit: 100,
      has_more: false,
      entries: [
        { rank: 1, client_id: '1', display_name: 'Alpha', avatar_id: '1', metric: metric1 },
        { rank: 2, client_id: '2', display_name: 'Beta', avatar_id: '2', metric: metric2 },
      ],
    })
    let participantSummaryCalls = 0
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('avatars')) return Promise.resolve(json(catalog))
      if (url.includes('/participants/221')) {
        participantSummaryCalls += 1
        return Promise.resolve(json({
          period: 'today',
          start: '2026-12-31',
          end: '2027-01-01',
          generated_at: '2026-12-31T12:00:00Z',
          participant: { client_id: '221', display_name: 'DeepTail', avatar_id: '2', reporting_clients: [] },
          standings: {
            usage: { rank: 221, metric: '2500' },
            cost: { rank: 20, metric: '50.00' },
            cache: { rank: 10, metric: '70.00' },
            success: { rank: 5, metric: '99.00' },
            ttft: { rank: 15, metric: '150.00' },
          },
          board_summaries: {
            usage: { total: 235, leader_client_id: '1', leader_metric: '10000', min_metric: '10', max_metric: '10000', median_metric: '2000' },
            cost: { total: 235, leader_client_id: '1', leader_metric: '100.00', min_metric: '1.00', max_metric: '100.00', median_metric: '20.00' },
            cache: { total: 235, leader_client_id: '1', leader_metric: '90.00', min_metric: '10.00', max_metric: '90.00', median_metric: '50.00' },
            success: { total: 235, leader_client_id: '1', leader_metric: '99.90', min_metric: '50.00', max_metric: '99.90', median_metric: '95.00' },
            ttft: { total: 235, leader_client_id: '1', leader_metric: '100.00', min_metric: '100.00', max_metric: '500.00', median_metric: '250.00' },
          },
          reference_board: 'usage',
          reference_leader: { client_id: '1', display_name: 'Alpha', avatar_id: '1', reporting_clients: [] },
          reference_metrics: { usage: '10000', cost: '100.00', cache: '90.00', success: '99.90', ttft: '100.00' },
        }))
      }
      const parsed = new URL(url, 'http://localhost')
      const [, board = 'usage'] = parsed.pathname.match(/leaderboards\/([^/]+)\//) ?? []
      if (board === 'usage' && parsed.searchParams.get('q')) {
        return Promise.resolve(json({
          ...data,
          board: 'usage',
          total: 1,
          total_participants: 235,
          offset: 0,
          limit: 100,
          has_more: false,
          summary: { total: 235, leader_client_id: '1', leader_metric: '10000', min_metric: '10', max_metric: '10000', median_metric: '2000' },
          top_entries: [{ rank: 1, client_id: '1', display_name: 'Alpha', avatar_id: '1', metric: '10000' }],
          entries: [{ rank: 221, client_id: '221', display_name: 'DeepTail', avatar_id: '2', metric: '2500' }],
        }))
      }
      return Promise.resolve(json(fullSibling(board, '100', '50')))
    }))

    // 先预热 4 个兄弟榜为单页完整缓存，再渲染带有服务端搜索词的主榜。
    const { setCachedLeaderboard } = await import('../../api/leaderboardCache')
    const now = Date.now()
    for (const siblingBoard of ['cost', 'cache', 'success', 'ttft'] as const) {
      const f = fullSibling(siblingBoard, '100.00', '50.00')
      setCachedLeaderboard({ ...f, board: siblingBoard, period: 'today', summary: null, top_entries: f.entries, query: '' }, now)
    }

    render(<LeaderboardPanel board="usage" period="today" searchQuery="DeepTail" arena />)
    await user.click(await screen.findByRole('button', { name: 'DeepTail' }))
    const dialog = screen.getByRole('dialog', { name: 'Participant metrics inspector' })
    expect(await within(dialog).findByRole('img', { name: 'Five-axis performance radar chart' })).toBeVisible()
    expect(participantSummaryCalls).toBe(1)
    // 2500 / 10000 -> sqrt(0.25) = 0.500，验证未按单条搜索结果错算成 1.000。
    const usageTileBar = dialog.querySelector<HTMLElement>('[data-standing-board="usage"] .inspector-stat-bar > span')!
    expect(usageTileBar.style.getPropertyValue('--tile-ratio')).toBe('0.500')
  })

  it('treats case-only search query changes as matched cache hits without marking previous result', async () => {
    const fetcher = vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('avatars')) return Promise.resolve(json(catalog))
      return Promise.resolve(json({
        ...data,
        total: 1,
        total_participants: 150,
        offset: 0,
        limit: 100,
        has_more: false,
        entries: [{ rank: 12, client_id: '12', display_name: 'AlphaNode', avatar_id: '1', metric: '500' }],
      }))
    })
    vi.stubGlobal('fetch', fetcher)

    const view = render(<LeaderboardPanel board="usage" period="today" searchQuery="Alpha" arena />)
    await screen.findByRole('button', { name: 'AlphaNode' })
    view.rerender(<LeaderboardPanel board="usage" period="today" searchQuery="alpha" arena />)
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Today · Token Usage' })).not.toHaveTextContent('Previous result')
    })
  })
})
