import { memo, useMemo, useState, type CSSProperties, type ReactNode } from 'react'
import { BrandMark } from './Brand'
import { ReportingClientBadges } from './ReportingClientBadges'
import { normalizeGitHubAvatarURL, type AvatarCatalog, type Board, type BoardSummary, type Entry, type Leaderboard } from '../api/leaderboards'
import { exactMetric, formatMetric, parseCurrencyCents, type MetricKind } from '../formatMetrics'
import { useI18n, type Locale } from '../i18n'
import { BOARD_METRIC_KINDS } from '../leaderboardLabels'

const unitSplitPattern = /(pts|ms|[KMBT%分dhms])/
const unitTokenPattern = /^(pts|ms|[KMBT%分dhms])$/
const BENTO_RING_CIRCUMFERENCE = 2 * Math.PI * 13

const ABOVE_FOLD_EAGER_ITEMS = 12

// 计算当前页榜单条目主指标的归一化比例映射 client_id -> ratio 字符串：
// - 优先使用后端下发的全榜 summary 极值，确保翻到任意第 N 页时进度条仍按全榜真实榜首比例渲染；
// - 若接口未提供 summary（如兼容旧响应），以未筛选的 baselineEntries 作为极值基准，避免本地筛选扭曲比例；
// - usage / cost 均使用 BigInt 精确比例（tokens / 美分整数），避免大数值溢出 Number 精度；
// - ttft 反向映射（毫秒越低响应越快，进度条越充盈）。
function computeMetricRatioMap(
  board: Board,
  entries: Entry[],
  baselineEntries: Entry[],
  summary: BoardSummary | null,
): Map<string, string> {
  const map = new Map<string, string>()
  if (entries.length === 0) return map
  if (board === 'usage' || board === 'cost') {
    const parseBig = (raw: string) => (
      board === 'usage'
        ? (/^\d+$/.test(raw) ? BigInt(raw) : 0n)
        : (parseCurrencyCents(raw) ?? 0n)
    )
    const values = entries.map((entry) => parseBig(entry.metric))
    let max = summary ? parseBig(summary.max_metric) : 0n
    for (const entry of baselineEntries) {
      const value = parseBig(entry.metric)
      if (value > max) max = value
    }
    for (const value of values) {
      if (value > max) max = value
    }
    entries.forEach((entry, index) => {
      const value = values[index]
      if (max <= 0n || value <= 0n) {
        map.set(entry.client_id, '0')
      } else {
        const ratio = Number((value * 1000n) / max) / 1000
        map.set(entry.client_id, Math.max(0.06, Math.min(1, ratio)).toFixed(3))
      }
    })
    return map
  }
  const parseNonNeg = (raw: string) => {
    const num = Number.parseFloat(raw)
    return Number.isFinite(num) && num >= 0 ? num : null
  }
  const parsed = entries.map((entry) => parseNonNeg(entry.metric))
  const baselineValid = baselineEntries
    .map((entry) => parseNonNeg(entry.metric))
    .filter((value): value is number => value !== null)
  if (board === 'ttft') {
    const valid = parsed.filter((value): value is number => value !== null)
    const allValid = baselineValid.length > 0 ? baselineValid : valid
    const summaryMin = summary ? Number.parseFloat(summary.min_metric) : Number.NaN
    const summaryMax = summary ? Number.parseFloat(summary.max_metric) : Number.NaN
    let min = Number.isFinite(summaryMin) && summaryMin >= 0 ? summaryMin : (allValid.length ? Math.min(...allValid) : 0)
    let max = Number.isFinite(summaryMax) && summaryMax >= 0 ? summaryMax : (allValid.length ? Math.max(...allValid) : 0)
    for (const value of allValid) {
      if (value < min) min = value
      if (value > max) max = value
    }
    for (const value of valid) {
      if (value < min) min = value
      if (value > max) max = value
    }
    entries.forEach((entry, index) => {
      const value = parsed[index]
      if (value === null || (allValid.length === 0 && !summary)) {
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
  const summaryMax = summary ? Number.parseFloat(summary.max_metric) : Number.NaN
  const max = Math.max(
    Number.isFinite(summaryMax) && summaryMax > 0 ? summaryMax : 0,
    ...baselineValid,
    ...parsed.filter((value): value is number => value !== null),
  )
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

export const Avatar = memo(function Avatar({ id, url, catalog }: { id: string; url?: string | null; catalog: AvatarCatalog | null }) {
  const primarySrc = normalizeGitHubAvatarURL(url)
  const sourceKey = `${primarySrc ?? ''}\0${id}`
  const [failure, setFailure] = useState<{ key: string; failed: string[] }>({ key: sourceKey, failed: [] })
  const failed = failure.key === sourceKey ? failure.failed : []
  const candidates = [primarySrc, catalog?.paths.get(id) ?? null, catalog?.defaultPath ?? null]
    .filter((value, index, list): value is string => Boolean(value) && list.indexOf(value) === index)
  const src = candidates.find((candidate) => !failed.includes(candidate)) ?? null
  return (
    <span className="avatar" aria-hidden="true">
      {src ? (
        <img
          key={src}
          src={src}
          alt=""
          width="44"
          height="44"
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => {
            setFailure((current) => {
              const list = current.key === sourceKey ? current.failed : []
              return list.includes(src) ? current : { key: sourceKey, failed: [...list, src] }
            })
          }}
        />
      ) : (
        <BrandMark />
      )}
    </span>
  )
})

const Amount = memo(function Amount({ value, kind, locale }: { value: string | null | undefined; kind: MetricKind; locale: Locale }) {
  const text = formatMetric(value, kind, locale)
  const parts = text.split(unitSplitPattern)
  return (
    <span className={`metric-number${value == null ? ' metric-missing' : ''}`} title={exactMetric(value, kind, locale)}>
      {parts.map((part, index) => {
        if (!part) return null
        return unitTokenPattern.test(part)
          ? <span key={index} className="metric-unit">{part}</span>
          : part
      })}
    </span>
  )
})

const LeaderboardTableRow = memo(function LeaderboardTableRow({
  entry,
  board,
  metricLabel,
  locale,
  ratio,
  deferred,
  avatars,
  isInspected,
  interactive,
  onInspect,
  renderAction,
}: {
  entry: Entry
  board: Board
  metricLabel: string
  locale: Locale
  ratio: string
  deferred: boolean
  avatars: AvatarCatalog | null
  isInspected: boolean
  interactive: boolean
  onInspect?: (clientId: string) => void
  renderAction?: (entry: Entry) => ReactNode
}) {
  const topClass = entry.rank <= 3 ? ` leaderboard-group--top leaderboard-group--rank-${entry.rank}` : ''
  return (
    <tr
      role="row"
      className={`leaderboard-row leaderboard-group${topClass}${deferred ? ' leaderboard-row--deferred' : ''}${isInspected ? ' leaderboard-group--inspected' : ''}`}
      data-inspected={isInspected ? 'true' : undefined}
      onClick={interactive && onInspect ? () => onInspect(entry.client_id) : undefined}
    >
      <td role="cell" className="rank-cell">
        <span className={`rank-number${entry.rank <= 3 ? ` rank-leading rank-${entry.rank}` : ''}`}>{entry.rank}</span>
      </td>
      <td role="cell" className="participant-cell">
        <div className="participant">
          <Avatar id={entry.avatar_id} url={entry.avatar_url} catalog={avatars} />
          {interactive && <span className="row-inspect-spark" aria-hidden="true" />}
          <div className="participant-identity">
            {interactive && onInspect ? (
              <button
                id={`participant-${entry.client_id}`}
                type="button"
                className="participant-inspect-btn"
                aria-pressed={isInspected}
                onClick={(event) => {
                  event.stopPropagation()
                  onInspect(entry.client_id)
                }}
              >
                {entry.display_name}
              </button>
            ) : (
              <span
                id={`${renderAction ? 'admin-' : ''}participant-${entry.client_id}`}
                className="participant-name-text"
              >
                {entry.display_name}
              </span>
            )}
            <ReportingClientBadges
              clients={entry.reporting_clients}
              className="participant-client-badges"
            />
          </div>
        </div>
      </td>
      <td
        role="cell"
        className="metric-value"
        data-label={metricLabel}
        style={{ '--metric-ratio': ratio } as CSSProperties}
      >
        <div className="metric-value-stack">
          <Amount value={entry.metric} kind={BOARD_METRIC_KINDS[board]} locale={locale} />
          <span className="metric-bar" aria-hidden="true">
            <span className="metric-bar-fill" />
          </span>
        </div>
      </td>
      {renderAction && <td role="cell" className="admin-row-action">{renderAction(entry)}</td>}
    </tr>
  )
})

const LeaderboardBentoCard = memo(function LeaderboardBentoCard({
  entry,
  board,
  locale,
  ratioStr,
  index,
  avatars,
  selected,
  onInspect,
}: {
  entry: Entry
  board: Board
  locale: Locale
  ratioStr: string
  index: number
  avatars: AvatarCatalog | null
  selected: boolean
  onInspect: (clientId: string) => void
}) {
  const ratio = Number.parseFloat(ratioStr)
  const strokeOffset = BENTO_RING_CIRCUMFERENCE * (1 - Math.max(0, Math.min(1, ratio)))
  return (
    <div
      role="listitem"
      className={`bento-contender-card${entry.rank <= 3 ? ` bento-contender-card--rank-${entry.rank}` : ''}${selected ? ' bento-contender-card--selected' : ''}${index < 8 ? ' bento-contender-card--stagger' : ''}${index >= ABOVE_FOLD_EAGER_ITEMS ? ' bento-contender-card--deferred' : ''}`}
      style={index < 8 ? ({ '--row-index': index } as CSSProperties) : undefined}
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
              strokeDasharray={BENTO_RING_CIRCUMFERENCE.toFixed(2)}
              strokeDashoffset={strokeOffset.toFixed(2)}
              transform="rotate(-90 16 16)"
            />
          </svg>
        </div>
      </div>

      <div className="bento-card-participant">
        <Avatar id={entry.avatar_id} url={entry.avatar_url} catalog={avatars} />
        <div className="bento-card-name-group">
          <button
            id={`participant-${entry.client_id}`}
            type="button"
            className="bento-participant-name participant-inspect-btn"
            aria-pressed={selected}
            onClick={(event) => {
              event.stopPropagation()
              onInspect(entry.client_id)
            }}
          >
            {entry.display_name}
          </button>
          <ReportingClientBadges
            clients={entry.reporting_clients}
            className="bento-client-badges"
          />
        </div>
      </div>

      <div className="bento-card-metric" style={{ '--metric-ratio': ratioStr } as CSSProperties}>
        <Amount value={entry.metric} kind={BOARD_METRIC_KINDS[board]} locale={locale} />
        <span className="metric-bar" aria-hidden="true">
          <span className="metric-bar-fill" />
        </span>
      </div>
    </div>
  )
})

export const LeaderboardTable = memo(function LeaderboardTable({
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
  const visibleEntries = entries ?? data.entries
  const ratioMap = useMemo(
    () => computeMetricRatioMap(data.board, visibleEntries, data.entries, data.summary),
    [data.board, visibleEntries, data.entries, data.summary],
  )
  const interactive = Boolean(onInspect) && !renderAction
  const metricLabel = m.boards[data.board].metric

  return (
    <table
      className={`leaderboard-table leaderboard-table--${data.board}${renderAction ? ' leaderboard-table--managed' : ''}${interactive ? ' leaderboard-table--interactive' : ''}`}
      role="table"
    >
      <caption className="table-caption">{m.panel.heading(m.periods[data.period], m.boards[data.board].label)}</caption>
      <thead role="rowgroup">
        <tr role="row" className="leaderboard-head-row">
          <th scope="col" role="columnheader">{m.table.rank}</th>
          <th scope="col" role="columnheader">{m.table.participant}</th>
          <th scope="col" role="columnheader" className="numeric-heading">{metricLabel}</th>
          {renderAction && <th scope="col" role="columnheader" className="admin-row-action">{m.table.action}</th>}
        </tr>
      </thead>
      {/* 单一 tbody + 槽位稳定 key：切页/切榜原地复用行 DOM；仅对首屏外行启用 content-visibility: auto 跳绘离屏行。 */}
      <tbody role="rowgroup" className="leaderboard-body">
        {visibleEntries.map((entry, index) => (
          <LeaderboardTableRow
            key={index}
            entry={entry}
            board={data.board}
            metricLabel={metricLabel}
            locale={locale}
            ratio={ratioMap.get(entry.client_id) ?? '0'}
            deferred={index >= ABOVE_FOLD_EAGER_ITEMS}
            avatars={avatars}
            isInspected={inspectedId === entry.client_id}
            interactive={interactive}
            onInspect={onInspect}
            renderAction={renderAction}
          />
        ))}
      </tbody>
    </table>
  )
})

export const LeaderboardBentoGrid = memo(function LeaderboardBentoGrid({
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
  const { locale } = useI18n()
  const ratioMap = useMemo(
    () => computeMetricRatioMap(data.board, entries, data.entries, data.summary),
    [data.board, entries, data.entries, data.summary],
  )

  return (
    <div className="bento-standings-grid" role="list">
      {entries.map((entry, index) => (
        <LeaderboardBentoCard
          key={index}
          entry={entry}
          board={data.board}
          locale={locale}
          ratioStr={ratioMap.get(entry.client_id) ?? '0'}
          index={index}
          avatars={avatars}
          selected={inspectedId === entry.client_id}
          onInspect={onInspect}
        />
      ))}
    </div>
  )
})
