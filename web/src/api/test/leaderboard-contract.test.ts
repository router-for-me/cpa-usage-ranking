import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchLeaderboard, type Board } from '../leaderboards'

function stubBoardResponse(
  board: Board,
  entryExtra: Record<string, unknown> = {},
  topLevel: Record<string, unknown> = {},
  headers: HeadersInit = { 'Content-Type': 'application/json' },
) {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
    board,
    period: 'today',
    start: '2026-11-16',
    end: '2026-11-17',
    generated_at: '2026-11-16T12:00:00Z',
    entries: [{
      rank: 1,
      client_id: '1',
      avatar_id: '1',
      display_name: '真实数据',
      metric: board === 'usage' ? '9223372036854775807' : '1234567.89',
      ...entryExtra,
    }],
    ...topLevel,
  }), { headers })))
}

afterEach(() => vi.unstubAllGlobals())

describe('leaderboard response contract for usage, cost, and reporting_clients', () => {
  it('preserves int64 token strings on usage and large decimal USD strings on cost', async () => {
    stubBoardResponse('usage', { metric: '9223372036854775807' })
    const usage = await fetchLeaderboard('usage', 'today', new AbortController().signal)
    expect(usage.board).toBe('usage')
    expect(usage.entries[0].metric).toBe('9223372036854775807')

    stubBoardResponse('cost', { metric: '9007199254740993.45' })
    const cost = await fetchLeaderboard('cost', 'today', new AbortController().signal)
    expect(cost.board).toBe('cost')
    expect(cost.entries[0].metric).toBe('9007199254740993.45')
  })

  it('preserves valid reporting_clients arrays, allows omission, and filters malformed arrays', async () => {
    stubBoardResponse('cost', {}, {
      entries: [
        { rank: 1, client_id: '1', avatar_id: '1', display_name: 'WithClients', reporting_clients: ['keeper', 'cpamp'], metric: '42.50' },
        { rank: 2, client_id: '2', avatar_id: '1', display_name: 'EmptyClients', reporting_clients: [], metric: '12.00' },
        { rank: 3, client_id: '3', avatar_id: '1', display_name: 'OmittedClients', metric: '5.00' },
        { rank: 4, client_id: '4', avatar_id: '1', display_name: 'BadClients', reporting_clients: ['keeper', 123], metric: '1.00' },
      ],
    })
    const board = await fetchLeaderboard('cost', 'today', new AbortController().signal)
    expect(board.entries.map((entry) => ({ name: entry.display_name, clients: entry.reporting_clients }))).toEqual([
      { name: 'WithClients', clients: ['keeper', 'cpamp'] },
      { name: 'EmptyClients', clients: [] },
      { name: 'OmittedClients', clients: undefined },
    ])
  })

  it('accepts open-ended periods (end: null), omitted content-type, and entries beyond 100', async () => {
    const entries = Array.from({ length: 105 }, (_, i) => ({
      rank: i + 1,
      client_id: String(i + 1),
      avatar_id: '1',
      display_name: `user-${i + 1}`,
      metric: String((105 - i) * 1000),
    }))
    stubBoardResponse('usage', {}, { end: null, entries }, {})
    const board = await fetchLeaderboard('usage', 'today', new AbortController().signal)
    expect(board.end).toBeNull()
    expect(board.entries).toHaveLength(105)
  })

  it('filters out entries missing basic fields without failing the entire board', async () => {
    stubBoardResponse('cost', {}, {
      entries: [
        { rank: 1, client_id: '1', avatar_id: '1', display_name: 'valid', metric: '51.16' },
        { rank: 'bad', client_id: '2' },
        null,
      ],
    })
    const board = await fetchLeaderboard('cost', 'today', new AbortController().signal)
    expect(board.entries).toHaveLength(1)
    expect(board.entries[0].display_name).toBe('valid')
  })

  it.each([
    { start: 123 },
    { end: 123 },
    { generated_at: null },
    { entries: 'not-an-array' },
  ])('rejects invalid top-level envelope %j', async (invalid) => {
    stubBoardResponse('usage', {}, invalid)
    await expect(fetchLeaderboard('usage', 'today', new AbortController().signal)).rejects.toThrow('Invalid leaderboard response. Please retry shortly.')
  })

  it('revalidates stale cache entries via If-None-Match and 304 Not Modified without re-downloading payload', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        board: 'usage',
        period: 'today',
        start: '2026-11-16',
        end: '2026-11-17',
        generated_at: '2026-11-16T12:00:00Z',
        total: 250,
        total_participants: 250,
        offset: 100,
        limit: 100,
        has_more: true,
        summary: { total: 250, leader_client_id: '1', leader_metric: '500000', min_metric: '100', max_metric: '500000', median_metric: '5000' },
        top_entries: [{ rank: 1, client_id: '1', avatar_id: '1', display_name: 'Leader', metric: '500000' }],
        entries: [{ rank: 101, client_id: '101', avatar_id: '1', display_name: 'Deep', metric: '4000' }],
      }), { status: 200, headers: { 'Content-Type': 'application/json', ETag: 'W/"page2-v1"' } }))
      .mockResolvedValueOnce(new Response(null, { status: 304, headers: { ETag: 'W/"page2-v1"' } }))
    vi.stubGlobal('fetch', fetcher)

    const first = await fetchLeaderboard('usage', 'today', new AbortController().signal, { page: 2, limit: 100 })
    expect(first.offset).toBe(100)
    expect(first.total).toBe(250)
    expect(first.has_more).toBe(true)
    expect(first.summary?.leader_metric).toBe('500000')
    expect(fetcher).toHaveBeenNthCalledWith(1, '/v1/leaderboards/usage/today?page=2', expect.anything())

    const second = await fetchLeaderboard('usage', 'today', new AbortController().signal, { page: 2, limit: 100 })
    expect(second).toBe(first)
    const secondInit = fetcher.mock.calls[1]?.[1] as RequestInit | undefined
    expect((secondInit?.headers as Record<string, string>)?.['If-None-Match']).toBe('W/"page2-v1"')
  })
})
