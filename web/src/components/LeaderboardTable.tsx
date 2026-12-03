import { useState, type CSSProperties, type ReactNode } from 'react'
import { RadarSparkIcon } from './BoardIcons'
import { BrandMark } from './Brand'
import { SpotlightCard } from './KineticPrimitives'
import { normalizeGitHubAvatarURL, type AvatarCatalog, type Board, type Entry, type Leaderboard, type OverallDetails } from '../api/leaderboards'
import { exactMetric, formatMetric, type MetricKind } from '../formatMetrics'
import { updateSpotlightCoords } from '../hooks/useKineticMotion'
import { useI18n, type Locale } from '../i18n'

const columns: { key: keyof OverallDetails; kind: MetricKind }[] = [
  { key: 'total_tokens', kind: 'count' },
  { key: 'request_count', kind: 'count' },
  { key: 'success_rate', kind: 'percent' },
  { key: 'cache_read_rate', kind: 'percent' },
  { key: 'ttft_mean_ms', kind: 'duration' },
  { key: 'latency_mean_ms', kind: 'duration' },
]
const kinds: Record<Board, MetricKind> = { overall: 'points', usage: 'count', cost: 'currency', cache: 'percent', success: 'points', ttft: 'duration' }
const unitSplitPattern = /(pts|ms|[$KMB%分dhms])/
const unitTokenPattern = /^(pts|ms|[$KMB%分dhms])$/

// 计算当前全量榜单条目主指标的归一化比例映射 client_id -> ratio 字符串：
// - usage 使用 BigInt 精确比例，避免 int64 溢出 Number 精度；
// - ttft 反向映射（毫秒越低响应越快，进度条越充盈）。
function computeMetricRatioMap(board: Board, entries: Entry[]): Map<string, string> {
  const map = new Map<string, string>()
  if (entries.length === 0) return map
  if (board === 'usage') {
    const counts = entries.map((entry) => (/^\d+$/.test(entry.metric) ? BigInt(entry.metric) : 0n))
    let max = 0n
    for (const value of counts) {
      if (value > max) max = value
    }
    entries.forEach((entry, index) => {
      const value = counts[index]
      if (max <= 0n || value <= 0n) {
        map.set(entry.client_id, '0')
      } else {
        const ratio = Number((value * 1000n) / max) / 1000
        map.set(entry.client_id, Math.max(0.06, Math.min(1, ratio)).toFixed(3))
      }
    })
    return map
  }
  const parsed = entries.map((entry) => {
    const num = Number.parseFloat(entry.metric)
    return Number.isFinite(num) && num >= 0 ? num : null
  })
  if (board === 'ttft') {
    const valid = parsed.filter((value): value is number => value !== null)
    const min = valid.length ? Math.min(...valid) : 0
    const max = valid.length ? Math.max(...valid) : 0
    entries.forEach((entry, index) => {
      const value = parsed[index]
      if (value === null || valid.length === 0) {
        map.set(entry.client_id, '0')
      } else if (max <= min) {
        map.set(entry.client_id, '1.000')
      } else {
        const normalized = 1 - ((value - min) / (max - min)) * 0.82
        map.set(entry.client_id, Math.max(0.18, Math.min(1, normalized)).toFixed(3))
      }
    })
    return map
  }
  const max = Math.max(0, ...parsed.filter((value): value is number => value !== null))
  entries.forEach((entry, index) => {
    const value = parsed[index]
    if (max <= 0 || value === null || value <= 0) {
      map.set(entry.client_id, '0')
    } else {
      map.set(entry.client_id, Math.max(0.06, Math.min(1, value / max)).toFixed(3))
    }
  })
  return map
}

export function Avatar({ id, url, catalog }: { id: string; url?: string | null; catalog: AvatarCatalog | null }) {
  const primarySrc = normalizeGitHubAvatarURL(url)
  const sourceKey = `${primarySrc ?? ''}\0${id}`
  const [failure, setFailure] = useState<{ key: string; failed: string[] }>({ key: sourceKey, failed: [] })
  const failed = failure.key === sourceKey ? failure.failed : []
  const candidates = [primarySrc, catalog?.paths.get(id) ?? null, catalog?.defaultPath ?? null]
    .filter((value, index, list): value is string => Boolean(value) && list.indexOf(value) === index)
  const src = candidates.find((candidate) => !failed.includes(candidate)) ?? null
  return (
    <span className="avatar" aria-hidden="true">
      <BrandMark />
      {src && (
        <img
          key={src}
          src={src}
          alt=""
          width="44"
          height="44"
          referrerPolicy="no-referrer"
          onError={() => {
            setFailure((current) => {
              const list = current.key === sourceKey ? current.failed : []
              return list.includes(src) ? current : { key: sourceKey, failed: [...list, src] }
            })
          }}
        />
      )}
    </span>
  )
}

function Amount({ value, kind, locale }: { value: string | null | undefined; kind: MetricKind; locale: Locale }) {
  const text = formatMetric(value, kind, locale)
  return (
    <span className={`metric-number${value == null ? ' metric-missing' : ''}`} title={exactMetric(value, kind, locale)}>
      {text.split(unitSplitPattern).filter(Boolean).map((part, index) => (
        <span key={index} className={unitTokenPattern.test(part) ? 'metric-unit' : undefined}>{part}</span>
      ))}
    </span>
  )
}

export function LeaderboardTable({
  data,
  entries,
  avatars,
  inspectedId,
  onInspect,
  renderAction,
}: {
  data: Leaderboard
  entries?: Entry[]
  avatars: AvatarCatalog | null
  inspectedId?: string | null
  onInspect?: (clientId: string) => void
  renderAction?: (entry: Entry) => ReactNode
}) {
  const { locale, m } = useI18n()
  const overall = data.board === 'overall'
  const visibleEntries = entries ?? data.entries
  const ratioMap = computeMetricRatioMap(data.board, data.entries)
  const interactive = Boolean(onInspect) && !renderAction

  return (
    <table
      className={`leaderboard-table leaderboard-table--${data.board}${renderAction ? ' leaderboard-table--managed' : ''}${interactive ? ' leaderboard-table--interactive' : ''}`}
      role="table"
    >
      <caption className="table-caption">{m.panel.heading(m.periods[data.period], m.boards[data.board].label)}</caption>
      <colgroup>
        <col className="rank-column" />
        <col className="participant-column" />
        <col className="primary-column" />
        {overall && columns.map(({ key }) => <col key={key} />)}
        {renderAction && <col className="admin-action-column" />}
      </colgroup>
      <thead role="rowgroup">
        <tr role="row">
          <th scope="col" role="columnheader">{m.table.rank}</th>
          <th scope="col" role="columnheader">{m.table.participant}</th>
          <th scope="col" role="columnheader" className="numeric-heading">{m.boards[data.board].metric}</th>
          {overall && columns.map(({ key }) => (
            <th key={key} scope="col" role="columnheader" className="numeric-heading">
              <span className="col-heading-inner">
                <span className={`col-dot col-dot--${key}`} aria-hidden="true" />
                {m.table.details[key]}
              </span>
            </th>
          ))}
          {renderAction && <th scope="col" role="columnheader" className="admin-row-action">{m.table.action}</th>}
        </tr>
      </thead>
      {visibleEntries.map((entry, index) => {
        const topClass = entry.rank <= 3 ? ` leaderboard-group--top leaderboard-group--rank-${entry.rank}` : ''
        const isInspected = inspectedId === entry.client_id
        return (
          <tbody
            key={entry.client_id}
            role="rowgroup"
            className={`leaderboard-group${topClass}${isInspected ? ' leaderboard-group--inspected' : ''}`}
            data-inspected={isInspected ? 'true' : undefined}
            style={{ '--row-index': Math.min(index, 14) } as CSSProperties}
          >
            <tr
              role="row"
              className="leaderboard-row"
              onPointerMove={interactive ? updateSpotlightCoords : undefined}
              onClick={interactive && onInspect ? () => onInspect(entry.client_id) : undefined}
            >
              <td role="cell" className="rank-cell">
                <span className={`rank-number${entry.rank <= 3 ? ` rank-leading rank-${entry.rank}` : ''}`}>{entry.rank}</span>
              </td>
              <td role="cell" className="participant-cell">
                <div className="participant">
                  <Avatar id={entry.avatar_id} url={entry.avatar_url} catalog={avatars} />
                  {interactive && <RadarSparkIcon className="row-inspect-spark" />}
                  <span id={`${renderAction ? 'admin-' : ''}participant-${entry.client_id}`}>{entry.display_name}</span>
                </div>
              </td>
              <td
                role="cell"
                className="metric-value"
                data-label={m.boards[data.board].metric}
                style={{ '--metric-ratio': ratioMap.get(entry.client_id) ?? '0' } as CSSProperties}
              >
                <div className="metric-value-stack">
                  <Amount value={entry.metric} kind={kinds[data.board]} locale={locale} />
                  <span className="metric-bar" aria-hidden="true">
                    <span className="metric-bar-fill" />
                  </span>
                </div>
              </td>
              {overall && columns.map(({ key, kind }) => (
                <td key={key} role="cell" className="detail-cell" data-metric-key={key} data-label={m.table.details[key]}>
                  <Amount value={entry.details?.[key]} kind={kind} locale={locale} />
                </td>
              ))}
              {renderAction && <td role="cell" className="admin-row-action">{renderAction(entry)}</td>}
            </tr>
          </tbody>
        )
      })}
    </table>
  )
}

export function LeaderboardBentoGrid({
  data,
  entries,
  avatars,
  inspectedId,
  onInspect,
}: {
  data: Leaderboard
  entries: Entry[]
  avatars: AvatarCatalog | null
  inspectedId: string | null
  onInspect: (clientId: string) => void
}) {
  const { locale, m } = useI18n()
  const overall = data.board === 'overall'
  const ratioMap = computeMetricRatioMap(data.board, data.entries)
  const circumference = 2 * Math.PI * 13

  return (
    <div className="bento-standings-grid" role="list">
      {entries.map((entry, index) => {
        const ratio = Number.parseFloat(ratioMap.get(entry.client_id) ?? '0')
        const strokeOffset = circumference * (1 - Math.max(0, Math.min(1, ratio)))
        const selected = inspectedId === entry.client_id
        return (
          <SpotlightCard
            key={entry.client_id}
            role="listitem"
            className={`bento-contender-card${entry.rank <= 3 ? ` bento-contender-card--rank-${entry.rank}` : ''}${selected ? ' bento-contender-card--selected' : ''}`}
            style={{ '--row-index': Math.min(index, 14) } as CSSProperties}
            onClick={() => onInspect(entry.client_id)}
          >
            <div className="bento-card-header">
              <span className={`rank-number${entry.rank <= 3 ? ` rank-leading rank-${entry.rank}` : ''}`}>{entry.rank}</span>
              <div className="bento-ring-wrap" aria-hidden="true">
                <svg width="32" height="32" viewBox="0 0 32 32">
                  <circle cx="16" cy="16" r="13" fill="none" stroke="var(--line-subtle)" strokeWidth="3" />
                  <circle
                    cx="16"
                    cy="16"
                    r="13"
                    fill="none"
                    stroke="var(--board-dot)"
                    strokeWidth="3"
                    strokeLinecap="round"
                    strokeDasharray={circumference.toFixed(2)}
                    strokeDashoffset={strokeOffset.toFixed(2)}
                    transform="rotate(-90 16 16)"
                  />
                </svg>
              </div>
            </div>

            <div className="bento-card-participant">
              <Avatar id={entry.avatar_id} url={entry.avatar_url} catalog={avatars} />
              <div className="bento-card-name-group">
                <span id={`participant-${entry.client_id}`} className="bento-participant-name">{entry.display_name}</span>
                <span className="bento-metric-label">{m.boards[data.board].metric}</span>
              </div>
            </div>

            <div className="bento-card-metric" style={{ '--metric-ratio': ratioMap.get(entry.client_id) ?? '0' } as CSSProperties}>
              <Amount value={entry.metric} kind={kinds[data.board]} locale={locale} />
              <span className="metric-bar" aria-hidden="true">
                <span className="metric-bar-fill" />
              </span>
            </div>

            {overall && entry.details && (
              <div className="bento-card-details">
                <div className="bento-mini-stat">
                  <span><i className="col-dot col-dot--total_tokens" aria-hidden="true" />{m.table.details.total_tokens}</span>
                  <Amount value={entry.details.total_tokens} kind="count" locale={locale} />
                </div>
                <div className="bento-mini-stat">
                  <span><i className="col-dot col-dot--request_count" aria-hidden="true" />{m.table.details.request_count}</span>
                  <Amount value={entry.details.request_count} kind="count" locale={locale} />
                </div>
                <div className="bento-mini-stat">
                  <span><i className="col-dot col-dot--success_rate" aria-hidden="true" />{m.table.details.success_rate}</span>
                  <Amount value={entry.details.success_rate} kind="percent" locale={locale} />
                </div>
                <div className="bento-mini-stat">
                  <span><i className="col-dot col-dot--ttft_mean_ms" aria-hidden="true" />{m.table.details.ttft_mean_ms}</span>
                  <Amount value={entry.details.ttft_mean_ms} kind="duration" locale={locale} />
                </div>
              </div>
            )}
          </SpotlightCard>
        )
      })}
    </div>
  )
}
