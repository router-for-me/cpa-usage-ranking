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
})
