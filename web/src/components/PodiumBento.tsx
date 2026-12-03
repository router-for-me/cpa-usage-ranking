import type { AvatarCatalog, Board, Entry, Leaderboard } from '../api/leaderboards'
import { exactMetric, formatMetric, type MetricKind } from '../formatMetrics'
import { useI18n, type Locale } from '../i18n'
import type { Messages } from '../i18n/messages'
import { PodiumCrestIcon, RadarSparkIcon } from './BoardIcons'
import { AnimatedMetric, SpotlightCard } from './KineticPrimitives'
import { Avatar } from './LeaderboardTable'

const boardKinds: Record<Board, MetricKind> = {
  overall: 'points',
  usage: 'count',
  cache: 'percent',
  success: 'points',
  ttft: 'duration',
}

function computePaceChip(board: Board, entry: Entry, leader: Entry, m: Messages): string {
  if (entry.client_id === leader.client_id || entry.rank === 1) return m.podium.paceLeader
  if (board === 'usage') {
    if (!/^\d+$/.test(entry.metric) || !/^\d+$/.test(leader.metric)) return m.podium.paceLeader
    const top = BigInt(leader.metric)
    if (top <= 0n) return m.podium.ofLeader('0')
    const permille = Number((BigInt(entry.metric) * 1000n) / top)
    return m.podium.ofLeader((permille / 10).toFixed(1))
  }
  const cur = Number.parseFloat(entry.metric)
  const top = Number.parseFloat(leader.metric)
  if (!Number.isFinite(cur) || !Number.isFinite(top) || top <= 0 || cur <= 0) return m.podium.ofLeader('0')
  if (board === 'ttft') {
    const pct = Math.min(100, Math.max(1, Math.round((top / cur) * 100)))
    return m.podium.ofLeader(String(pct))
  }
  const pct = Math.min(100, Math.max(0, (cur / top) * 100)).toFixed(1)
  return m.podium.ofLeader(pct)
}

function PodiumTelemetryChips({ entry, board, leader, locale, m }: { entry: Entry; board: Board; leader: Entry; locale: Locale; m: Messages }) {
  if (board === 'overall' && entry.details) {
    return (
      <div className="podium-chips" aria-hidden="true">
        <span className="podium-chip podium-chip--violet">
          <i className="podium-chip-dot" />
          {formatMetric(entry.details.total_tokens, 'count', locale)}
        </span>
        <span className="podium-chip podium-chip--emerald">
          <i className="podium-chip-dot" />
          {formatMetric(entry.details.success_rate, 'percent', locale)}
        </span>
        {entry.details.cache_read_rate != null && (
          <span className="podium-chip podium-chip--teal">
            <i className="podium-chip-dot" />
            {formatMetric(entry.details.cache_read_rate, 'percent', locale)}
          </span>
        )}
        {entry.details.ttft_mean_ms != null && (
          <span className="podium-chip podium-chip--sapphire">
            <i className="podium-chip-dot" />
            {formatMetric(entry.details.ttft_mean_ms, 'duration', locale)}
          </span>
        )}
      </div>
    )
  }
  return (
    <div className="podium-chips" aria-hidden="true">
      <span className="podium-chip podium-chip--pace">
        <i className="podium-chip-dot" />
        {computePaceChip(board, entry, leader, m)}
      </span>
    </div>
  )
}

export function PodiumBento({
  data,
  avatars,
  inspectedId,
  onInspect,
}: {
  data: Leaderboard
  avatars: AvatarCatalog | null
  inspectedId: string | null
  onInspect: (clientId: string) => void
}) {
  const { locale, m } = useI18n()
  const topEntries = data.entries.slice(0, 3)
  if (topEntries.length === 0) return null
  const leader = topEntries[0]
  const kind = boardKinds[data.board]

  return (
    <section
      className={`podium-bento podium-bento--count-${topEntries.length}`}
      data-board={data.board}
      aria-label={m.podium.sectionAria}
    >
      {topEntries.map((entry, idx) => {
        const slot = idx + 1
        const badgeLabel = slot === 1 ? m.podium.rank1Badge : slot === 2 ? m.podium.rank2Badge : m.podium.rank3Badge
        const selected = inspectedId === entry.client_id
        return (
          <SpotlightCard
            key={entry.client_id}
            className={`podium-card podium-card--slot-${slot}${selected ? ' podium-card--selected' : ''}`}
            aria-label={m.podium.inspectCardAria(entry.rank, entry.display_name)}
            aria-pressed={selected}
            onActivate={() => onInspect(entry.client_id)}
          >
            <div className="podium-card-top" aria-hidden="true">
              <span className={`podium-medal podium-medal--${slot}`}>
                <PodiumCrestIcon rank={slot} />
                <span>#{entry.rank}</span>
              </span>
              <span className="podium-tier-tag">{badgeLabel}</span>
            </div>

            <div className="podium-identity" aria-hidden="true">
              <div className={`podium-avatar-halo podium-avatar-halo--${slot}`}>
                <Avatar id={entry.avatar_id} url={entry.avatar_url} catalog={avatars} />
              </div>
              <div className="podium-name-wrap">
                <span className="podium-name">{entry.display_name}</span>
                <span className="podium-metric-caption">{m.boards[data.board].metric}</span>
              </div>
            </div>

            <div className="podium-score-block" aria-hidden="true" title={exactMetric(entry.metric, kind, locale)}>
              <AnimatedMetric value={entry.metric} kind={kind} locale={locale} className="podium-score-value" />
            </div>

            <PodiumTelemetryChips entry={entry} board={data.board} leader={leader} locale={locale} m={m} />

            <div className="podium-inspect-footer" aria-hidden="true">
              <RadarSparkIcon className="podium-inspect-icon" />
              <span>{m.podium.inspectHint}</span>
            </div>
          </SpotlightCard>
        )
      })}
    </section>
  )
}
