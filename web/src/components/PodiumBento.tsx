import { memo, type CSSProperties } from 'react'
import type { AvatarCatalog, Board, Entry, Leaderboard } from '../api/leaderboards'
import { exactMetric, parseCurrencyCents } from '../formatMetrics'
import { useI18n } from '../i18n'
import type { Messages } from '../i18n/messages'
import { BOARD_METRIC_KINDS } from '../leaderboardLabels'
import { PodiumCrestIcon, RadarSparkIcon } from './BoardIcons'
import { AnimatedMetric, SpotlightCard } from './KineticPrimitives'
import { Avatar } from './LeaderboardTable'
import { ReportingClientBadges } from './ReportingClientBadges'

// 使用 BigInt 精确计算 usage/cost 与 #1 榜首的占比及进度条比例，避免超大 Token 或 USD 金额损失精度。
function computePaceInfo(board: Board, entry: Entry, leader: Entry, m: Messages): { label: string; ratio: string } {
  if (entry.client_id === leader.client_id || entry.rank === 1) {
    return { label: m.podium.paceLeader, ratio: '1.000' }
  }
  if (board === 'usage' || board === 'cost') {
    const cur = board === 'usage'
      ? (/^\d+$/.test(entry.metric) ? BigInt(entry.metric) : null)
      : parseCurrencyCents(entry.metric)
    const top = board === 'usage'
      ? (/^\d+$/.test(leader.metric) ? BigInt(leader.metric) : null)
      : parseCurrencyCents(leader.metric)
    if (cur === null || top === null) return { label: m.podium.paceLeader, ratio: '1.000' }
    if (top <= 0n || cur <= 0n) return { label: m.podium.ofLeader('0'), ratio: '0.080' }
    const permille = Math.min(1000, Math.max(0, Number((cur * 1000n) / top)))
    const ratio = Math.max(0.08, Math.min(1, permille / 1000)).toFixed(3)
    return { label: m.podium.ofLeader((permille / 10).toFixed(1)), ratio }
  }
  const cur = Number.parseFloat(entry.metric)
  const top = Number.parseFloat(leader.metric)
  if (!Number.isFinite(cur) || !Number.isFinite(top) || top <= 0 || cur <= 0) {
    return { label: m.podium.ofLeader('0'), ratio: '0.080' }
  }
  if (board === 'ttft') {
    const rawRatio = top / cur
    const pct = Math.min(100, Math.max(1, Math.round(rawRatio * 100)))
    return { label: m.podium.ofLeader(String(pct)), ratio: Math.max(0.14, Math.min(1, rawRatio)).toFixed(3) }
  }
  const rawRatio = cur / top
  const pct = Math.min(100, Math.max(0, rawRatio * 100)).toFixed(1)
  return { label: m.podium.ofLeader(pct), ratio: Math.max(0.08, Math.min(1, rawRatio)).toFixed(3) }
}

export const PodiumBento = memo(function PodiumBento({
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
  const topEntries = (data.top_entries.length > 0 ? data.top_entries : data.entries).slice(0, 3)
  if (topEntries.length === 0) return null
  const leader = topEntries[0]
  const kind = BOARD_METRIC_KINDS[data.board]

  return (
    <section
      className={`podium-bento podium-bento--count-${topEntries.length}`}
      data-board={data.board}
      aria-label={m.podium.sectionAria}
    >
      {topEntries.map((entry, idx) => {
        const slot = idx + 1
        const medalRank = Math.min(3, Math.max(1, entry.rank))
        const badgeLabel = entry.rank === 1 ? m.podium.rank1Badge : entry.rank === 2 ? m.podium.rank2Badge : m.podium.rank3Badge
        const selected = inspectedId === entry.client_id
        const pace = computePaceInfo(data.board, entry, leader, m)
        // 按固定领奖台槽位复用 DOM，切榜时原地更新内容，杜绝 Top1 卸载重播动画和高度跳动。
        return (
          <SpotlightCard
            key={`slot-${slot}`}
            className={`podium-card podium-card--slot-${slot}${selected ? ' podium-card--selected' : ''}`}
            data-podium-client-id={entry.client_id}
            style={{ '--podium-ratio': pace.ratio } as CSSProperties}
            aria-label={m.podium.inspectCardAria(entry.rank, entry.display_name)}
            aria-pressed={selected}
            onActivate={() => onInspect(entry.client_id)}
          >
            <div className="podium-head" aria-hidden="true">
              <div className="podium-identity">
                <div className={`podium-avatar-halo podium-avatar-halo--${medalRank}`}>
                  <Avatar id={entry.avatar_id} url={entry.avatar_url} catalog={avatars} />
                </div>
                <div className="podium-name-wrap">
                  <span className="podium-name" title={entry.display_name}>{entry.display_name}</span>
                  <ReportingClientBadges
                    clients={entry.reporting_clients}
                    className="podium-client-badges"
                    decorative
                  />
                </div>
              </div>
              <span className={`podium-medal podium-medal--${medalRank}`}>
                <PodiumCrestIcon rank={medalRank} />
                <span>#{entry.rank}</span>
              </span>
            </div>

            <div className="podium-hero" aria-hidden="true">
              <div className="podium-metric-row">
                <div className="podium-score-block" title={exactMetric(entry.metric, kind, locale)}>
                  <AnimatedMetric value={entry.metric} kind={kind} locale={locale} className="podium-score-value" />
                </div>
                <span className="podium-chip podium-chip--pace">
                  <i className="podium-chip-dot" />
                  {pace.label}
                </span>
              </div>
              <span className="podium-gauge-track">
                <span className="podium-gauge-fill" />
              </span>
            </div>

            <div className="podium-inspect-footer" aria-hidden="true">
              <span className="podium-inspect-link">
                <RadarSparkIcon className="podium-inspect-icon" />
                <span>{m.podium.inspectHint}</span>
              </span>
              <span className="podium-tier-tag">{badgeLabel}</span>
            </div>
          </SpotlightCard>
        )
      })}
    </section>
  )
})
