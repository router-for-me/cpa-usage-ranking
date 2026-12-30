import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { setLocale } from '../i18n'
import { Leaderboards } from './Leaderboards'

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } })
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

it('places a compact refresh action before the cache time in the same header', async () => {
  vi.stubGlobal('fetch', vi.fn((path: RequestInfo | URL) => Promise.resolve(json(String(path).includes('avatars') ? { default_avatar_id: 1, avatars: [{ avatar_id: 1, path: 'images/001.webp' }] } : { board: 'usage', period: 'today', start: '2026-11-16', end: '2026-11-17', generated_at: '2026-11-16T01:00:00Z', entries: [] }))))
  render(<Leaderboards session={{ enabled: true, authenticated: true }} onExpired={vi.fn()} />)
  const button = await screen.findByRole('button', { name: 'Refresh' })
  const time = screen.getByText('Cached at 2026-11-16 01:00:00 UTC')
  expect(button).toHaveClass('admin-refresh')
  expect(button.parentElement).toBe(time.parentElement)
  expect(button.compareDocumentPosition(time) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
  expect(button.closest('.board-heading')).not.toBeNull()
})

it('highlights the requested board immediately while keeping the loaded sheet and disabled action until it arrives', async () => {
  let finish!: (response: Response) => void
  const row = { client_id: '1', display_name: 'Old Participant', avatar_id: '1', rank: 1, metric: '90000' }
  const base = { board: 'usage', period: 'today', start: '2026-11-16', end: '2026-11-17', generated_at: '2026-11-16T01:00:00Z', entries: [row] }
  vi.stubGlobal('fetch', vi.fn((path: RequestInfo | URL) => {
    if (String(path).includes('avatars')) return Promise.resolve(json({}))
    if (String(path).includes('/cost/')) return new Promise<Response>((resolve) => { finish = resolve })
    return Promise.resolve(json(base))
  }))
  const events = userEvent.setup()
  const { container } = render(<Leaderboards session={{ enabled: true, authenticated: true }} onExpired={vi.fn()} />)
  await screen.findByRole('row', { name: /Old Participant/ })
  const stage = container.querySelector('.admin-board-stage')!
  expect(stage).toHaveAttribute('data-board', 'usage')
  expect(Array.from(stage.querySelectorAll('.board-control button')).map((btn) => btn.getAttribute('data-board-option'))).toEqual([
    'usage',
    'cost',
    'cache',
    'success',
    'ttft',
  ])
  expect(screen.queryByRole('button', { name: /Overall|综合总榜/ })).not.toBeInTheDocument()
  await events.click(screen.getByRole('button', { name: 'Total Cost' }))
  await waitFor(() => expect(finish).toBeDefined())
  expect(stage).toHaveAttribute('data-board', 'cost')
  expect(stage.querySelector('.leaderboard-result')).toHaveAttribute('data-board', 'usage')
  expect(screen.getByRole('heading', { name: 'Today · Token Usage' })).toBeVisible()
  expect(screen.getByRole('button', { name: 'Total Cost' })).toHaveAttribute('aria-pressed', 'true')
  expect(screen.getByRole('button', { name: 'Exclude' })).toBeDisabled()
  expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
  expect(screen.queryByText(/Loading|Previous result/)).not.toBeInTheDocument()
  await act(async () => finish(json({ ...base, board: 'cost', entries: [{ ...row, display_name: 'New Participant', metric: '1234.56' }] })))
  expect(await screen.findByRole('heading', { name: 'Today · Total Cost' })).toBeVisible()
  expect(stage).toHaveAttribute('data-board', 'cost')
  expect(stage.querySelector('.leaderboard-result')).toHaveAttribute('data-board', 'cost')
  expect(screen.getByRole('row', { name: /New Participant/ })).toBeVisible()
  expect(screen.getByRole('button', { name: 'Exclude' })).toBeEnabled()
})

it('confirms global exclusion and replaces the whole table with published server ranks and scores', async () => {
  let hidden = false
  const fetcher = vi.fn((path: RequestInfo | URL, init?: RequestInit) => {
    const url = String(path)
    if (url.includes('ranking-visibility') && init?.method === 'PUT') { hidden = true; return Promise.resolve(json({ hidden: true })) }
    if (url.includes('avatars')) return Promise.resolve(json({ default_avatar_id: 1, avatars: [{ avatar_id: 1, path: 'images/001.webp' }] }))
    const [, board = 'usage'] = url.match(/leaderboards\/([^/]+)\//) ?? []
    return Promise.resolve(json({
      board,
      period: 'today',
      start: '2026-11-16',
      end: '2026-11-17',
      generated_at: hidden ? '2026-11-16T01:00:01Z' : '2026-11-16T01:00:00Z',
      entries: hidden
        ? [{ client_id: '2', display_name: 'other', avatar_id: '1', rank: 1, metric: board === 'success' ? '95.00' : '95000' }]
        : [{ client_id: '1', display_name: 'target', avatar_id: '1', rank: 1, metric: board === 'success' ? '90.00' : '90000' }, { client_id: '2', display_name: 'other', avatar_id: '1', rank: 2, metric: board === 'success' ? '80.00' : '80000' }],
    }))
  })
  vi.stubGlobal('fetch', fetcher)
  const events = userEvent.setup()
  render(<Leaderboards session={{ enabled: true, authenticated: true, csrf_token: 'csrf' }} onExpired={vi.fn()} />)
  await screen.findByRole('row', { name: /target/ })
  await events.click(screen.getByRole('button', { name: 'Stability' }))
  let row = await screen.findByRole('row', { name: /target/ })
  expect(within(row).getByRole('button', { name: 'Exclude' })).toHaveClass('admin-button--moderation')
  expect(screen.getByRole('columnheader', { name: 'Action' })).toHaveClass('admin-row-action')
  expect(within(row).getByRole('button', { name: 'Exclude' }).closest('td')).toHaveClass('admin-row-action')
  expect(screen.queryByRole('button', { name: /Exclude all|全部下榜/ })).not.toBeInTheDocument()
  const trigger = within(row).getByRole('button', { name: 'Exclude' })
  await events.click(trigger)
  expect(screen.getByRole('dialog')).toHaveTextContent('Removes this client from all leaderboards while keeping data and accepting future reports.')
  expect(screen.getByRole('button', { name: 'Confirm' })).toHaveClass('admin-button--danger-solid')
  await events.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(trigger).toHaveFocus()
  expect(fetcher.mock.calls.some(([path]) => String(path).includes('ranking-visibility'))).toBe(false)
  await events.click(trigger)
  await events.click(screen.getByRole('button', { name: 'Confirm' }))
  expect(await screen.findByTitle('95.00 pts')).toBeVisible()
  expect(screen.queryByRole('row', { name: /target/ })).not.toBeInTheDocument()
  expect(document.querySelector('.admin-notice')).toBeNull()
  row = screen.getByRole('row', { name: /other/ })
  expect(within(row).getByText('1', { exact: true })).toBeVisible()
  act(() => setLocale('zh'))
  expect(await screen.findByTitle('95.00 分')).toBeVisible()
  const write = fetcher.mock.calls.find(([path]) => String(path).includes('ranking-visibility'))
  expect(JSON.parse(String(write?.[1]?.body))).toEqual({ hidden: true })
})

it('hides model sync when disabled and runs csrf-protected manual sync with transient feedback when enabled', async () => {
  act(() => setLocale('en'))
  const emptyBoard = { board: 'usage', period: 'today', start: '2026-11-16', end: '2026-11-17', generated_at: '2026-11-16T01:00:00Z', entries: [] }
  vi.stubGlobal('fetch', vi.fn((path: RequestInfo | URL) => Promise.resolve(json(String(path).includes('avatars') ? { default_avatar_id: 1, avatars: [] } : emptyBoard))))
  const hidden = render(<Leaderboards session={{ enabled: true, authenticated: true, models_refresh_enabled: false }} onExpired={vi.fn()} />)
  await screen.findByRole('button', { name: 'Refresh' })
  expect(screen.queryByRole('button', { name: 'Sync models' })).not.toBeInTheDocument()
  hidden.unmount()

  let finishSync!: (response: Response) => void
  const syncCalls: Array<{ url: string; init?: RequestInit }> = []
  vi.stubGlobal('fetch', vi.fn((path: RequestInfo | URL, init?: RequestInit) => {
    const url = String(path)
    if (url === '/v1/admin/models/refresh') {
      syncCalls.push({ url, init })
      return new Promise<Response>((resolve) => { finishSync = resolve })
    }
    return Promise.resolve(json(url.includes('avatars') ? { default_avatar_id: 1, avatars: [] } : emptyBoard))
  }))
  const user = userEvent.setup()
  render(<Leaderboards session={{ enabled: true, authenticated: true, csrf_token: 'csrf-sync', models_refresh_enabled: true }} onExpired={vi.fn()} />)
  const syncBtn = await screen.findByRole('button', { name: 'Sync models' })
  const refreshBtn = screen.getByRole('button', { name: 'Refresh' })
  const time = screen.getByText('Cached at 2026-11-16 01:00:00 UTC')
  expect(syncBtn).toHaveClass('admin-button', 'admin-refresh')
  expect(syncBtn.parentElement).toBe(refreshBtn.parentElement)
  expect(syncBtn.parentElement).toBe(time.parentElement)

  await user.click(syncBtn)
  expect(screen.getByRole('button', { name: 'Syncing…' })).toBeDisabled()
  expect(syncCalls).toHaveLength(1)
  expect(syncCalls[0].init?.method).toBe('POST')
  expect(syncCalls[0].init?.body).toBeUndefined()
  expect(syncCalls[0].init?.headers).toEqual({ 'X-CSRF-Token': 'csrf-sync' })

  await act(async () => finishSync(json({ updated: true, model_count: 133, updated_at: '2026-11-30T10:00:00Z' })))
  expect(await screen.findByRole('button', { name: 'Updated (133)' })).toBeEnabled()
  expect(document.querySelector('.admin-notice')).toBeNull()
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

  act(() => setLocale('zh'))
  expect(screen.getByRole('button', { name: '已更新（133）' })).toBeVisible()

  // 第二次点击返回 updated: false -> 显示“已是最新（133）”。
  await user.click(screen.getByRole('button', { name: '已更新（133）' }))
  expect(screen.getByRole('button', { name: '正在同步…' })).toBeDisabled()
  await act(async () => finishSync(json({ updated: false, model_count: 133, updated_at: '2026-11-30T10:00:00Z' })))
  expect(await screen.findByRole('button', { name: '已是最新（133）' })).toBeEnabled()
  act(() => setLocale('en'))
  expect(screen.getByRole('button', { name: 'Up to date (133)' })).toBeVisible()
})

it('shows localized model sync errors in role=alert and calls onExpired on 401', async () => {
  act(() => setLocale('en'))
  const emptyBoard = { board: 'usage', period: 'today', start: '2026-11-16', end: '2026-11-17', generated_at: '2026-11-16T01:00:00Z', entries: [] }
  const responses = [
    new Response(JSON.stringify({ error: { code: 'models_upstream_unavailable', message: 'down' } }), { status: 502, headers: { 'Content-Type': 'application/json' } }),
    new Response(JSON.stringify({ error: { code: 'models_upstream_invalid', message: 'bad' } }), { status: 502, headers: { 'Content-Type': 'application/json' } }),
    new Response(JSON.stringify({ error: { code: 'models_refresh_unavailable', message: 'busy' } }), { status: 503, headers: { 'Content-Type': 'application/json', 'Retry-After': '1' } }),
    new Response(JSON.stringify({ error: { code: 'models_refresh_disabled', message: 'off' } }), { status: 409, headers: { 'Content-Type': 'application/json' } }),
    new Response(JSON.stringify({ error: { code: 'session_required', message: 'expired' } }), { status: 401, headers: { 'Content-Type': 'application/json' } }),
  ]
  vi.stubGlobal('fetch', vi.fn((path: RequestInfo | URL) => {
    const url = String(path)
    if (url === '/v1/admin/models/refresh') return Promise.resolve(responses.shift()!)
    return Promise.resolve(json(url.includes('avatars') ? { default_avatar_id: 1, avatars: [] } : emptyBoard))
  }))
  const onExpired = vi.fn()
  const user = userEvent.setup()
  render(<Leaderboards session={{ enabled: true, authenticated: true, csrf_token: 'csrf-err', models_refresh_enabled: true }} onExpired={onExpired} />)

  await user.click(await screen.findByRole('button', { name: 'Sync models' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Unable to reach the remote model catalog')
  act(() => setLocale('zh'))
  expect(screen.getByRole('alert')).toHaveTextContent('无法连接远程模型目录')
  act(() => setLocale('en'))

  await user.click(screen.getByRole('button', { name: 'Sync models' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Remote model catalog failed validation')

  await user.click(screen.getByRole('button', { name: 'Sync models' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Service temporarily unavailable (503). Please retry.')
  act(() => setLocale('zh'))
  expect(screen.getByRole('alert')).toHaveTextContent('服务暂时不可用（503），请重试。')
  act(() => setLocale('en'))

  await user.click(screen.getByRole('button', { name: 'Sync models' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Model catalog remote sync is not configured')
  expect(onExpired).not.toHaveBeenCalled()

  await user.click(screen.getByRole('button', { name: 'Sync models' }))
  await waitFor(() => expect(onExpired).toHaveBeenCalledTimes(1))
})

it('waits past 15s up to server sync budget, reverts transient label after 4s, and drops stale errors on tab switch', async () => {
  act(() => setLocale('en'))
  const emptyBoard = { board: 'usage', period: 'today', start: '2026-11-16', end: '2026-11-17', generated_at: '2026-11-16T01:00:00Z', entries: [] }
  let finishSync!: (response: Response) => void
  vi.stubGlobal('fetch', vi.fn((path: RequestInfo | URL, init?: RequestInit) => {
    const url = String(path)
    if (url === '/v1/admin/models/refresh') {
      return new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
        finishSync = resolve
      })
    }
    if (url.includes('/v1/admin/users')) return Promise.resolve(json({ items: [], next_cursor: '' }))
    return Promise.resolve(json(url.includes('avatars') ? { default_avatar_id: 1, avatars: [] } : emptyBoard))
  }))
  render(<Leaderboards session={{ enabled: true, authenticated: true, csrf_token: 'csrf-budget', models_refresh_enabled: true }} onExpired={vi.fn()} />)
  const syncBtn = await screen.findByRole('button', { name: 'Sync models' })

  vi.useFakeTimers()
  fireEvent.click(syncBtn)
  expect(screen.getByRole('button', { name: 'Syncing…' })).toBeDisabled()

  // 20s is within the 25s server sync budget (10s fetch + 15s register) and must not abort at 15s.
  await act(async () => { vi.advanceTimersByTime(20_000) })
  expect(screen.getByRole('button', { name: 'Syncing…' })).toBeDisabled()

  await act(async () => finishSync(json({ updated: true, model_count: 140, updated_at: '2026-11-30T10:00:00Z' })))
  expect(screen.getByRole('button', { name: 'Updated (140)' })).toBeEnabled()

  // Transient button label reverts after 4s.
  await act(async () => { vi.advanceTimersByTime(4_000) })
  expect(screen.getByRole('button', { name: 'Sync models' })).toBeEnabled()

  // Switching away while a sync is in flight drops stale errors when returning.
  fireEvent.click(screen.getByRole('button', { name: 'Sync models' }))
  fireEvent.click(screen.getByRole('button', { name: 'Excluded Users' }))
  await act(async () => finishSync(new Response(JSON.stringify({ error: { code: 'models_upstream_unavailable', message: 'down' } }), { status: 502, headers: { 'Content-Type': 'application/json' } })))
  fireEvent.click(screen.getByRole('button', { name: 'Active Board' }))
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})

it('paginates, searches full board, and excludes deep-ranked participants beyond rank 100', async () => {
  act(() => setLocale('en'))
  let excluded = false
  const fetcher = vi.fn((path: RequestInfo | URL, init?: RequestInit) => {
    const url = String(path)
    if (url.includes('ranking-visibility') && init?.method === 'PUT') {
      excluded = true
      return Promise.resolve(json({ hidden: true }))
    }
    if (url.includes('avatars')) return Promise.resolve(json({ default_avatar_id: 1, avatars: [{ avatar_id: 1, path: 'images/001.webp' }] }))
    const parsed = new URL(url, 'http://localhost')
    const pageNum = Number(parsed.searchParams.get('page') ?? '1')
    const qVal = parsed.searchParams.get('q') ?? ''
    if (qVal.toLowerCase().includes('deep')) {
      return Promise.resolve(json({
        board: 'usage',
        period: 'today',
        start: '2026-11-16',
        end: '2026-11-17',
        generated_at: excluded ? '2026-11-16T01:00:01Z' : '2026-11-16T01:00:00Z',
        total: excluded ? 0 : 1,
        total_participants: excluded ? 149 : 150,
        offset: 0,
        limit: 100,
        has_more: false,
        entries: excluded ? [] : [{ client_id: '105', display_name: 'DeepUser', avatar_id: '1', rank: 105, metric: '1234' }],
      }))
    }
    return Promise.resolve(json({
      board: 'usage',
      period: 'today',
      start: '2026-11-16',
      end: '2026-11-17',
      generated_at: excluded ? '2026-11-16T01:00:01Z' : '2026-11-16T01:00:00Z',
      total: excluded ? 149 : 150,
      total_participants: excluded ? 149 : 150,
      offset: (pageNum - 1) * 100,
      limit: 100,
      has_more: pageNum === 1,
      entries: pageNum === 2
        ? [{ client_id: '105', display_name: 'DeepUser', avatar_id: '1', rank: 105, metric: '1234' }]
        : [{ client_id: '1', display_name: 'TopUser', avatar_id: '1', rank: 1, metric: '90000' }],
    }))
  })
  vi.stubGlobal('fetch', fetcher)

  const user = userEvent.setup()
  render(<Leaderboards session={{ enabled: true, authenticated: true, csrf_token: 'csrf-deep' }} onExpired={vi.fn()} />)
  await screen.findByRole('row', { name: /TopUser/ })
  expect(screen.getByText('Showing 1–1 of 150')).toBeVisible()

  await user.click(screen.getByRole('button', { name: 'Page 2' }))
  await screen.findByRole('row', { name: /DeepUser/ })
  expect(fetcher).toHaveBeenCalledWith('/v1/leaderboards/usage/today?page=2', expect.anything())

  // 在管理端直接通过全榜搜索定位第 105 名并执行全局下榜。
  const searchbox = screen.getByRole('searchbox', { name: 'Filter participants by name' })
  await user.type(searchbox, 'Deep{Enter}')
  const deepRow = await screen.findByRole('row', { name: /DeepUser/ })
  expect(fetcher).toHaveBeenCalledWith('/v1/leaderboards/usage/today?q=Deep', expect.anything())

  await user.click(within(deepRow).getByRole('button', { name: 'Exclude' }))
  await user.click(screen.getByRole('button', { name: 'Confirm' }))
  await waitFor(() => expect(screen.queryByRole('row', { name: /DeepUser/ })).not.toBeInTheDocument())
  expect(fetcher.mock.calls.some(([path]) => String(path).includes('users/105/ranking-visibility'))).toBe(true)
})

it('clamps back to the last valid page after excluding the sole participant on the final page', async () => {
  act(() => setLocale('en'))
  let excluded = false
  const fetcher = vi.fn((path: RequestInfo | URL, init?: RequestInit) => {
    const url = String(path)
    if (url.includes('ranking-visibility') && init?.method === 'PUT') {
      excluded = true
      return Promise.resolve(json({ hidden: true }))
    }
    if (url.includes('avatars')) return Promise.resolve(json({ default_avatar_id: 1, avatars: [{ avatar_id: 1, path: 'images/001.webp' }] }))
    const parsed = new URL(url, 'http://localhost')
    const pageNum = Number(parsed.searchParams.get('page') ?? '1')
    const total = excluded ? 100 : 101
    return Promise.resolve(json({
      board: 'usage',
      period: 'today',
      start: '2026-11-16',
      end: '2026-11-17',
      generated_at: excluded ? '2026-11-16T01:00:01Z' : '2026-11-16T01:00:00Z',
      total,
      total_participants: total,
      offset: (pageNum - 1) * 100,
      limit: 100,
      has_more: pageNum * 100 < total,
      entries: pageNum === 2
        ? (excluded ? [] : [{ client_id: '101', display_name: 'LastPageSole', avatar_id: '1', rank: 101, metric: '500' }])
        : [{ client_id: '1', display_name: 'FirstPageLeader', avatar_id: '1', rank: 1, metric: '90000' }],
    }))
  })
  vi.stubGlobal('fetch', fetcher)

  const user = userEvent.setup()
  render(<Leaderboards session={{ enabled: true, authenticated: true, csrf_token: 'csrf-clamp' }} onExpired={vi.fn()} />)
  await screen.findByRole('row', { name: /FirstPageLeader/ })
  await user.click(screen.getByRole('button', { name: 'Page 2' }))
  const soleRow = await screen.findByRole('row', { name: /LastPageSole/ })

  await user.click(within(soleRow).getByRole('button', { name: 'Exclude' }))
  await user.click(screen.getByRole('button', { name: 'Confirm' }))
  // 末页唯一条目下榜后自动回退到第 1 页并展示有效条目，不停留在空第 2 页。
  expect(await screen.findByRole('row', { name: /FirstPageLeader/ })).toBeVisible()
})
