import { useEffect, useState, type CSSProperties } from 'react'
import { fetchLeaderboard, type AvatarCatalog, type Board, type Entry, type Leaderboard } from '../api/leaderboards'
import { exactMetric, formatMetric, parseCurrencyCents } from '../formatMetrics'
import { useI18n } from '../i18n'
import { BOARD_METRIC_KINDS, BOARD_ORDER } from '../leaderboardLabels'
import { ChevronStepIcon, CloseIcon, RadarSparkIcon } from './BoardIcons'
import { SpotlightCard } from './KineticPrimitives'
import { Avatar } from './LeaderboardTable'

const BOARD_TONES: Record<Board, { tone: string; dotVar: string }> = {
  usage: { tone: 'violet', dotVar: 'var(--prism-violet-dot)' },
  cost: { tone: 'coral', dotVar: 'var(--prism-coral-dot)' },
  cache: { tone: 'teal', dotVar: 'var(--prism-teal-dot)' },
  success: { tone: 'emerald', dotVar: 'var(--prism-emerald-dot)' },
  ttft: { tone: 'sapphire', dotVar: 'var(--prism-sapphire-dot)' },
}

const ABSENT_RADAR_SCORE = 0.12

function bigIntSqrtScore(value: bigint | null, max: bigint): number {
  if (value === null || value <= 0n || max <= 0n) return 0.14
  // 对跨数量级的 Token 与 USD 金额采用平方根压缩，兼顾头部与中腰部节点辨识度。
  const linear = Number((value * 10000n) / max) / 10000
  return Math.max(0.14, Math.min(1, Math.sqrt(linear)))
}

function computeBoardScore(board: Board, clientId: string, leaderboard: Leaderboard): number {
  const item = leaderboard.entries.find((candidate) => candidate.client_id === clientId)
  if (!item) return ABSENT_RADAR_SCORE

  if (board === 'usage') {
    let max = 0n
    for (const candidate of leaderboard.entries) {
      if (/^\d+$/.test(candidate.metric)) {
        const parsed = BigInt(candidate.metric)
        if (parsed > max) max = parsed
      }
    }
    const val = /^\d+$/.test(item.metric) ? BigInt(item.metric) : null
    return bigIntSqrtScore(val, max)
  }

  if (board === 'cost') {
    let max = 0n
    for (const candidate of leaderboard.entries) {
      const parsed = parseCurrencyCents(candidate.metric)
      if (parsed !== null && parsed > max) max = parsed
    }
    return bigIntSqrtScore(parseCurrencyCents(item.metric), max)
  }

  if (board === 'ttft') {
    const valid: number[] = []
    for (const candidate of leaderboard.entries) {
      const ms = Number.parseFloat(candidate.metric)
      if (Number.isFinite(ms) && ms >= 0) valid.push(ms)
    }
    const ms = Number.parseFloat(item.metric)
    if (!Number.isFinite(ms) || ms < 0 || valid.length === 0) return 0.14
    const minMs = Math.min(...valid)
    const maxMs = Math.max(...valid)
    if (maxMs <= minMs) return 1
    return Math.max(0.14, Math.min(1, 1 - ((ms - minMs) / (maxMs - minMs)) * 0.86))
  }

  const raw = Number.parseFloat(item.metric)
  if (!Number.isFinite(raw) || raw <= 0) return 0.14
  return Math.max(0.14, Math.min(1, raw / 100))
}

function computeCrossBoardRadarScores(
  clientId: string,
  boards: Record<Board, Leaderboard>,
): [number, number, number, number, number] {
  return [
    computeBoardScore('usage', clientId, boards.usage),
    computeBoardScore('cost', clientId, boards.cost),
    computeBoardScore('cache', clientId, boards.cache),
    computeBoardScore('success', clientId, boards.success),
    computeBoardScore('ttft', clientId, boards.ttft),
  ]
}

function radarPoint(axisIndex: number, radiusRatio: number, cx = 140, cy = 124, maxR = 72): [number, number] {
  const angle = ((-90 + axisIndex * 72) * Math.PI) / 180
  const r = maxR * radiusRatio
  return [Number((cx + Math.cos(angle) * r).toFixed(2)), Number((cy + Math.sin(angle) * r).toFixed(2))]
}

function buildPolygonPoints(scores: readonly number[]): string {
  return scores
    .map((score, index) => {
      const [x, y] = radarPoint(index, score)
      return `${x},${y}`
    })
    .join(' ')
}

function computeBenchmarkRatios(board: Board, selected: Entry, entries: Entry[]): {
  selectedRatio: number
  leaderRatio: number
  medianRatio: number
  leaderValue: string
  medianValue: string
} {
  const leader = entries[0] ?? selected
  const midEntry = entries[Math.floor((entries.length - 1) / 2)] ?? selected

  if (board === 'usage' || board === 'cost') {
    const parseBig = (value: string) => (
      board === 'usage'
        ? (/^\d+$/.test(value) ? BigInt(value) : 0n)
        : (parseCurrencyCents(value) ?? 0n)
    )
    const max = parseBig(leader.metric)
    const ratioOf = (value: string) => {
      if (max <= 0n) return 0
      const parsed = parseBig(value)
      if (parsed <= 0n) return 0
      const r = Number((parsed * 1000n) / max) / 1000
      return Math.max(0.06, Math.min(1, r))
    }
    return {
      selectedRatio: ratioOf(selected.metric),
      leaderRatio: max > 0n ? 1 : 0,
      medianRatio: ratioOf(midEntry.metric),
      leaderValue: leader.metric,
      medianValue: midEntry.metric,
    }
  }

  const nums = entries.map((e) => Number.parseFloat(e.metric)).filter((n) => Number.isFinite(n) && n >= 0)
  const selNum = Number.parseFloat(selected.metric)
  const leadNum = Number.parseFloat(leader.metric)
  const medNum = Number.parseFloat(midEntry.metric)

  if (board === 'ttft') {
    const min = nums.length ? Math.min(...nums) : 0
    const max = nums.length ? Math.max(...nums) : 1
    const speed = (v: number) => {
      if (!Number.isFinite(v)) return 0
      if (max <= min) return 1
      return Math.max(0.18, Math.min(1, 1 - ((v - min) / (max - min)) * 0.82))
    }
    return {
      selectedRatio: speed(selNum),
      leaderRatio: speed(leadNum),
      medianRatio: speed(medNum),
      leaderValue: leader.metric,
      medianValue: midEntry.metric,
    }
  }

  const max = Math.max(1, ...nums)
  const norm = (v: number) => (Number.isFinite(v) && v > 0 ? Math.max(0.06, Math.min(1, v / max)) : 0)
  return {
    selectedRatio: norm(selNum),
    leaderRatio: norm(leadNum),
    medianRatio: norm(medNum),
    leaderValue: leader.metric,
    medianValue: midEntry.metric,
  }
}

export function TelemetryInspector({
  data,
  entry,
  avatars,
  onSelect,
  onClose,
}: {
  data: Leaderboard
  entry: Entry
  avatars: AvatarCatalog | null
  onSelect: (clientId: string) => void
  onClose: () => void
}) {
  const { locale, m } = useI18n()
  const currentIndex = data.entries.findIndex((item) => item.client_id === entry.client_id)
  const prevEntry = currentIndex > 0 ? data.entries[currentIndex - 1] : null
  const nextEntry = currentIndex >= 0 && currentIndex < data.entries.length - 1 ? data.entries[currentIndex + 1] : null

  const snapshotKey = `${data.board}/${data.period}/${data.generated_at}`
  const [siblings, setSiblings] = useState<{ key: string; boards: Partial<Record<Board, Leaderboard>> } | null>(null)

  // 打开透视面板时按周期懒加载其余 4 榜快照，切换榜单/周期或关闭时通过 AbortController 取消在途请求。
  useEffect(() => {
    const controller = new AbortController()
    let active = true
    const otherBoards = BOARD_ORDER.filter((boardKey) => boardKey !== data.board)
    void Promise.allSettled(
      otherBoards.map((boardKey) =>
        fetchLeaderboard(boardKey, data.period, controller.signal).then((lb) => [boardKey, lb] as const),
      ),
    ).then((results) => {
      if (!active) return
      const loaded: Partial<Record<Board, Leaderboard>> = {}
      for (const item of results) {
        if (item.status === 'fulfilled') {
          const [boardKey, lb] = item.value
          loaded[boardKey] = lb
        }
      }
      setSiblings({ key: snapshotKey, boards: loaded })
    })
    return () => {
      active = false
      controller.abort()
    }
  }, [data.board, data.period, snapshotKey])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      } else if (event.key === 'ArrowLeft' && prevEntry) {
        event.preventDefault()
        onSelect(prevEntry.client_id)
      } else if (event.key === 'ArrowRight' && nextEntry) {
        event.preventDefault()
        onSelect(nextEntry.client_id)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [nextEntry, onClose, onSelect, prevEntry])

  const kind = BOARD_METRIC_KINDS[data.board]
  const total = Math.max(1, data.entries.length)
  const topPercent = Math.max(1, Math.ceil((entry.rank / total) * 100))
  const leader = data.entries[0] ?? entry

  const loadedSiblings = siblings?.key === snapshotKey ? siblings.boards : null
  const combinedBoards: Partial<Record<Board, Leaderboard>> = {
    ...loadedSiblings,
    [data.board]: data,
  }
  const hasRadar = BOARD_ORDER.every((boardKey) => Boolean(combinedBoards[boardKey]))
  const fullBoards = hasRadar ? (combinedBoards as Record<Board, Leaderboard>) : null

  const selectedScores = fullBoards ? computeCrossBoardRadarScores(entry.client_id, fullBoards) : null
  const leaderScores = fullBoards ? computeCrossBoardRadarScores(leader.client_id, fullBoards) : null

  const axisDefinitions = [
    { board: 'usage' as const, label: m.inspector.axes.usage, color: BOARD_TONES.usage.dotVar, anchor: 'middle' as const, dx: 0, dy: -10 },
    { board: 'cost' as const, label: m.inspector.axes.cost, color: BOARD_TONES.cost.dotVar, anchor: 'start' as const, dx: 9, dy: 3 },
    { board: 'cache' as const, label: m.inspector.axes.cache, color: BOARD_TONES.cache.dotVar, anchor: 'start' as const, dx: 7, dy: 12 },
    { board: 'success' as const, label: m.inspector.axes.success, color: BOARD_TONES.success.dotVar, anchor: 'end' as const, dx: -7, dy: 12 },
    { board: 'ttft' as const, label: m.inspector.axes.ttft, color: BOARD_TONES.ttft.dotVar, anchor: 'end' as const, dx: -9, dy: 3 },
  ]

  const benchmark = !hasRadar ? computeBenchmarkRatios(data.board, entry, data.entries) : null

  return (
    <aside
      className="telemetry-inspector-backdrop"
      data-board={data.board}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <SpotlightCard
        className="telemetry-inspector"
        role="region"
        aria-label={m.inspector.regionAria}
      >
        <div className="inspector-topbar">
          <div className="inspector-eyebrow">
            <RadarSparkIcon className="inspector-eyebrow-icon" />
            <span>{m.boards[data.board].label}</span>
            <span className="inspector-percentile-pill">{m.inspector.percentileChip(topPercent)}</span>
          </div>
          <div className="inspector-controls">
            <button
              type="button"
              className="inspector-icon-btn"
              disabled={!prevEntry}
              aria-label={m.inspector.prevAria}
              onClick={() => prevEntry && onSelect(prevEntry.client_id)}
            >
              <ChevronStepIcon direction="prev" />
            </button>
            <button
              type="button"
              className="inspector-icon-btn"
              disabled={!nextEntry}
              aria-label={m.inspector.nextAria}
              onClick={() => nextEntry && onSelect(nextEntry.client_id)}
            >
              <ChevronStepIcon direction="next" />
            </button>
            <button
              type="button"
              className="inspector-icon-btn inspector-close-btn"
              aria-label={m.inspector.closeAria}
              onClick={onClose}
            >
              <CloseIcon />
            </button>
          </div>
        </div>

        <div className="inspector-hero">
          <div className="inspector-identity">
            <span className={`rank-number${entry.rank <= 3 ? ` rank-${entry.rank}` : ''}`} aria-hidden="true">
              {entry.rank}
            </span>
            <Avatar id={entry.avatar_id} url={entry.avatar_url} catalog={avatars} />
            <div className="inspector-identity-copy">
              <h3 className="inspector-name">{entry.display_name}</h3>
              <p className="inspector-exact-meta">
                {m.inspector.exactLabel}: <strong>{exactMetric(entry.metric, kind, locale)}</strong>
              </p>
            </div>
          </div>
          <div className="inspector-primary-score" aria-hidden="true">
            <span className="inspector-primary-caption">{m.boards[data.board].metric}</span>
            <span className="inspector-primary-value">{formatMetric(entry.metric, kind, locale)}</span>
          </div>
        </div>

        {fullBoards && selectedScores && leaderScores ? (
          <div className="inspector-radar-layout">
            <div className="inspector-radar-card">
              <div className="inspector-section-head">
                <h4>{m.inspector.radarTitle}</h4>
                <p>{m.inspector.radarSubtitle}</p>
              </div>
              <svg
                className="prism-radar-svg"
                viewBox="0 0 280 240"
                role="img"
                aria-label={m.inspector.radarAria}
              >
                <defs>
                  <linearGradient id="prism-radar-fill" x1="0%" y1="0%" x2="100%" y2="100%">
                    <stop offset="0%" stopColor="var(--prism-violet-dot)" stopOpacity="0.26" />
                    <stop offset="50%" stopColor="var(--prism-coral-dot)" stopOpacity="0.22" />
                    <stop offset="100%" stopColor="var(--prism-teal-dot)" stopOpacity="0.28" />
                  </linearGradient>
                </defs>
                {[0.25, 0.5, 0.75, 1].map((ring) => (
                  <polygon
                    key={ring}
                    points={buildPolygonPoints([ring, ring, ring, ring, ring])}
                    fill="none"
                    stroke="var(--line)"
                    strokeWidth={ring === 1 ? '1.2' : '1'}
                    strokeDasharray={ring < 1 ? '2 2' : undefined}
                  />
                ))}
                {axisDefinitions.map((axis, idx) => {
                  const [x, y] = radarPoint(idx, 1)
                  return (
                    <g key={axis.board}>
                      <line x1="140" y1="124" x2={x} y2={y} stroke="var(--line)" strokeWidth="1" />
                      <text
                        x={x + axis.dx}
                        y={y + axis.dy}
                        textAnchor={axis.anchor}
                        className="radar-axis-label"
                      >
                        {axis.label}
                      </text>
                    </g>
                  )
                })}
                {entry.client_id !== leader.client_id && (
                  <polygon
                    className="radar-leader-poly"
                    points={buildPolygonPoints(leaderScores)}
                    fill="rgba(240, 82, 40, 0.05)"
                    stroke="var(--prism-coral-dot)"
                    strokeWidth="1.4"
                    strokeDasharray="4 3"
                  />
                )}
                <polygon
                  className="radar-active-poly"
                  points={buildPolygonPoints(selectedScores)}
                  fill="url(#prism-radar-fill)"
                  stroke="var(--board-dot)"
                  strokeWidth="2.2"
                  strokeLinejoin="round"
                />
                {selectedScores.map((score, idx) => {
                  const [x, y] = radarPoint(idx, score)
                  return (
                    <circle
                      key={axisDefinitions[idx].board}
                      className="radar-vertex-dot"
                      cx={x}
                      cy={y}
                      r="4.2"
                      fill={axisDefinitions[idx].color}
                      stroke="#ffffff"
                      strokeWidth="1.8"
                    />
                  )
                })}
              </svg>
            </div>

            <div className="inspector-detail-bento">
              {BOARD_ORDER.map((boardKey, tileIdx) => {
                const boardData = fullBoards[boardKey]
                const boardEntry = boardData.entries.find((item) => item.client_id === entry.client_id) ?? null
                const tileKind = BOARD_METRIC_KINDS[boardKey]
                const { tone } = BOARD_TONES[boardKey]
                const isCurrentBoard = boardKey === data.board
                const barRatio = boardEntry ? selectedScores[tileIdx] : 0
                return (
                  <div
                    key={boardKey}
                    data-standing-board={boardKey}
                    className={`inspector-stat-tile inspector-stat-tile--${tone}${isCurrentBoard ? ' inspector-stat-tile--active' : ''}`}
                  >
                    <div className="inspector-stat-head">
                      <span className="inspector-stat-label">
                        <i className={`col-dot col-dot--${boardKey}`} aria-hidden="true" />
                        {m.boards[boardKey].label}
                      </span>
                      {boardEntry ? (
                        <span className="inspector-rank-badge">#{boardEntry.rank}</span>
                      ) : (
                        <span className="inspector-rank-badge inspector-rank-badge--unranked">{m.inspector.unranked}</span>
                      )}
                    </div>
                    <div className="inspector-stat-body">
                      <strong
                        className={`inspector-stat-value${boardEntry ? '' : ' metric-missing'}`}
                        title={boardEntry ? exactMetric(boardEntry.metric, tileKind, locale) : undefined}
                      >
                        {boardEntry ? formatMetric(boardEntry.metric, tileKind, locale) : '—'}
                      </strong>
                      <span className="inspector-stat-bar" aria-hidden="true">
                        <span style={{ '--tile-ratio': barRatio.toFixed(3) } as CSSProperties} />
                      </span>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        ) : benchmark && (
          <div className="inspector-benchmark-card">
            <h4>{m.inspector.benchmarkTitle}</h4>
            <div className="benchmark-rows">
              <div className="benchmark-row">
                <div className="benchmark-row-meta">
                  <span>{m.inspector.selectedNode}</span>
                  <strong>{formatMetric(entry.metric, kind, locale)}</strong>
                </div>
                <div className="benchmark-track" aria-hidden="true">
                  <span className="benchmark-fill benchmark-fill--selected" style={{ width: `${(benchmark.selectedRatio * 100).toFixed(1)}%` }} />
                </div>
              </div>
              <div className="benchmark-row">
                <div className="benchmark-row-meta">
                  <span>{m.inspector.leaderNode}</span>
                  <strong>{formatMetric(benchmark.leaderValue, kind, locale)}</strong>
                </div>
                <div className="benchmark-track" aria-hidden="true">
                  <span className="benchmark-fill benchmark-fill--leader" style={{ width: `${(benchmark.leaderRatio * 100).toFixed(1)}%` }} />
                </div>
              </div>
              <div className="benchmark-row">
                <div className="benchmark-row-meta">
                  <span>{m.inspector.medianNode}</span>
                  <strong>{formatMetric(benchmark.medianValue, kind, locale)}</strong>
                </div>
                <div className="benchmark-track" aria-hidden="true">
                  <span className="benchmark-fill benchmark-fill--median" style={{ width: `${(benchmark.medianRatio * 100).toFixed(1)}%` }} />
                </div>
              </div>
            </div>
          </div>
        )}
      </SpotlightCard>
    </aside>
  )
}
