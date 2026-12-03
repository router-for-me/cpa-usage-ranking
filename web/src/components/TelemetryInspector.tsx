import { useEffect, type CSSProperties } from 'react'
import type { AvatarCatalog, Board, Entry, Leaderboard, OverallDetails } from '../api/leaderboards'
import { exactMetric, formatMetric, type MetricKind } from '../formatMetrics'
import { useI18n } from '../i18n'
import { ChevronStepIcon, CloseIcon, RadarSparkIcon } from './BoardIcons'
import { SpotlightCard } from './KineticPrimitives'
import { Avatar } from './LeaderboardTable'

const boardKinds: Record<Board, MetricKind> = {
  overall: 'points',
  usage: 'count',
  cache: 'percent',
  success: 'points',
  ttft: 'duration',
}

const detailTiles: { key: keyof OverallDetails; kind: MetricKind; tone: string }[] = [
  { key: 'total_tokens', kind: 'count', tone: 'violet' },
  { key: 'request_count', kind: 'count', tone: 'coral' },
  { key: 'success_rate', kind: 'percent', tone: 'emerald' },
  { key: 'cache_read_rate', kind: 'percent', tone: 'teal' },
  { key: 'ttft_mean_ms', kind: 'duration', tone: 'sapphire' },
  { key: 'latency_mean_ms', kind: 'duration', tone: 'amber' },
]

function bigIntRatio(raw: string | undefined | null, max: bigint): number {
  if (!raw || !/^\d+$/.test(raw) || max <= 0n) return 0.14
  const val = BigInt(raw)
  if (val <= 0n) return 0.14
  // 对跨数量级的大整数采用平滑平方根压缩，兼顾头部巨鲸与中腰部节点的可辨识度
  const linear = Number((val * 10000n) / max) / 10000
  return Math.max(0.16, Math.min(1, Math.sqrt(linear)))
}

function computeRadarScores(entry: Entry, entries: Entry[]): [number, number, number, number, number] {
  let maxTokens = 0n
  let maxRequests = 0n
  const ttfts: number[] = []

  for (const item of entries) {
    const d = item.details
    if (!d) continue
    if (/^\d+$/.test(d.total_tokens)) {
      const t = BigInt(d.total_tokens)
      if (t > maxTokens) maxTokens = t
    }
    if (/^\d+$/.test(d.request_count)) {
      const r = BigInt(d.request_count)
      if (r > maxRequests) maxRequests = r
    }
    if (d.ttft_mean_ms != null) {
      const ms = Number.parseFloat(d.ttft_mean_ms)
      if (Number.isFinite(ms) && ms >= 0) ttfts.push(ms)
    }
  }

  const d = entry.details
  if (!d) return [0.2, 0.2, 0.2, 0.2, 0.2]

  const tokenScore = bigIntRatio(d.total_tokens, maxTokens)
  const requestScore = bigIntRatio(d.request_count, maxRequests)

  const rawSuccess = Number.parseFloat(d.success_rate)
  const reliabilityScore = Number.isFinite(rawSuccess) ? Math.max(0.16, Math.min(1, rawSuccess / 100)) : 0.16

  const rawCache = d.cache_read_rate != null ? Number.parseFloat(d.cache_read_rate) : 0
  const cacheScore = Number.isFinite(rawCache) ? Math.max(0.16, Math.min(1, rawCache / 100)) : 0.16

  let velocityScore = 0.2
  if (d.ttft_mean_ms != null && ttfts.length > 0) {
    const ms = Number.parseFloat(d.ttft_mean_ms)
    if (Number.isFinite(ms) && ms >= 0) {
      const minMs = Math.min(...ttfts)
      const maxMs = Math.max(...ttfts)
      velocityScore = maxMs <= minMs ? 0.95 : Math.max(0.18, Math.min(1, 1 - ((ms - minMs) / (maxMs - minMs)) * 0.82))
    }
  }

  return [tokenScore, requestScore, reliabilityScore, cacheScore, velocityScore]
}

function radarPoint(axisIndex: number, radiusRatio: number, cx = 130, cy = 122, maxR = 74): [number, number] {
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

  if (board === 'usage') {
    const parseBig = (v: string) => (/^\d+$/.test(v) ? BigInt(v) : 0n)
    const max = parseBig(leader.metric)
    const ratioOf = (v: string) => {
      if (max <= 0n) return 0
      const r = Number((parseBig(v) * 1000n) / max) / 1000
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

  const kind = boardKinds[data.board]
  const total = Math.max(1, data.entries.length)
  const topPercent = Math.max(1, Math.ceil((entry.rank / total) * 100))
  const hasRadar = data.board === 'overall' && Boolean(entry.details)
  const leader = data.entries[0] ?? entry

  const selectedScores = hasRadar ? computeRadarScores(entry, data.entries) : null
  const leaderScores = hasRadar ? computeRadarScores(leader, data.entries) : null

  const axisDefinitions = [
    { label: m.inspector.axes.tokens, color: 'var(--prism-violet-dot)', anchor: 'middle' as const, dx: 0, dy: -10 },
    { label: m.inspector.axes.requests, color: 'var(--prism-coral-dot)', anchor: 'start' as const, dx: 9, dy: 3 },
    { label: m.inspector.axes.reliability, color: 'var(--prism-emerald-dot)', anchor: 'start' as const, dx: 7, dy: 12 },
    { label: m.inspector.axes.cache, color: 'var(--prism-teal-dot)', anchor: 'end' as const, dx: -7, dy: 12 },
    { label: m.inspector.axes.velocity, color: 'var(--prism-sapphire-dot)', anchor: 'end' as const, dx: -9, dy: 3 },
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

        {hasRadar && selectedScores && leaderScores ? (
          <div className="inspector-radar-layout">
            <div className="inspector-radar-card">
              <div className="inspector-section-head">
                <h4>{m.inspector.radarTitle}</h4>
                <p>{m.inspector.radarSubtitle}</p>
              </div>
              <svg
                className="prism-radar-svg"
                viewBox="0 0 260 236"
                role="img"
                aria-label={m.inspector.radarAria}
              >
                <defs>
                  <linearGradient id="prism-radar-fill" x1="0%" y1="0%" x2="100%" y2="100%">
                    <stop offset="0%" stopColor="var(--prism-coral-dot)" stopOpacity="0.28" />
                    <stop offset="50%" stopColor="var(--prism-violet-dot)" stopOpacity="0.22" />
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
                    <g key={axis.label}>
                      <line x1="130" y1="122" x2={x} y2={y} stroke="var(--line)" strokeWidth="1" />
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
                      key={axisDefinitions[idx].label}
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
              {detailTiles.map(({ key, kind: tileKind, tone }, tileIdx) => {
                const raw = entry.details?.[key]
                const barRatio = tileIdx < 5 ? selectedScores[tileIdx] : (raw != null ? 0.62 : 0)
                return (
                  <div key={key} className={`inspector-stat-tile inspector-stat-tile--${tone}`}>
                    <span className="inspector-stat-label">
                      <i className={`col-dot col-dot--${key}`} aria-hidden="true" />
                      {m.table.details[key]}
                    </span>
                    <strong className="inspector-stat-value" title={exactMetric(raw, tileKind, locale)}>
                      {formatMetric(raw, tileKind, locale)}
                    </strong>
                    <span className="inspector-stat-bar" aria-hidden="true">
                      <span style={{ '--tile-ratio': barRatio.toFixed(3) } as CSSProperties} />
                    </span>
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
