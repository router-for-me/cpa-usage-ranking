import { memo, useDeferredValue, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { SpotlightCard } from '../../components/KineticPrimitives'
import { exactMetric, formatCount, parseCurrencyCents } from '../../formatMetrics'
import { useI18n } from '../../i18n'
import type { ModelsResponse } from '../api'
import {
  deriveRankingRows,
  formatDelta,
  formatDurationMs,
  formatPercent,
  formatSharePercent,
  sortRankingRows,
  type ModelRankingRow,
  type RankingSortKey,
  type SortDirection,
} from '../derive'
import { VendorLogo } from '../VendorLogo'

export interface ModelRankingSectionProps {
  models: ModelsResponse | null
  loading: boolean
  error: string | null
  onRetry: () => void
  /** 为 PR5 模型详情弹窗预留的行点击入口。 */
  onSelectModel?: (model: string) => void
}

interface ColumnDef {
  key: RankingSortKey
  label: string
  numeric: boolean
  defaultDir: SortDirection
  /** 分组起始列（质量组、成本组）左侧加分隔线。 */
  groupStart?: boolean
}

const DEFAULT_VISIBLE_ROWS = 10

// 把「45.91 M」「98.6%」「3.40 s」拆成数字与单位，单位用更小更浅的字显示；
// 只处理「单个数字 + 单位」，其余（如「207」「—」「1 m 05 s」）原样返回。
function MetricText({ text }: { text: string }) {
  const match = /^([<>]?[\d.,]+)(\s?)([A-Za-z%]+)$/.exec(text)
  if (!match) return <>{text}</>
  // 保留原有空格，复制文本和读屏内容与拆分前一致。
  return (
    <>
      {match[1]}
      <span className="insights-unit">{match[2]}{match[3]}</span>
    </>
  )
}

// 排行表花费显示完整金额（千分位、两位小数），不缩写为 M / B。
function formatFullCurrency(value: string | null): string {
  const cents = parseCurrencyCents(value)
  if (cents === null) return value ?? '—'
  return `$${(cents / 100n).toLocaleString('en-US')}.${String(cents % 100n).padStart(2, '0')}`
}

const RANKING_TABLE_ID = 'insights-ranking-table'

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function deltaToneClass(delta: number | null): string {
  if (delta === null || delta === 0) return 'insights-delta--flat'
  return delta > 0 ? 'insights-delta--up' : 'insights-delta--down'
}

function formatMsCell(value: number | null): { text: string; title?: string } {
  if (value === null) return { text: '—' }
  return {
    text: formatDurationMs(value),
    title: `${value.toFixed(1)} ms`,
  }
}

const RankingTableRow = memo(function RankingTableRow({
  row,
  locale,
  inspectAria,
  onSelectModel,
}: {
  row: ModelRankingRow
  locale: 'en' | 'zh'
  inspectAria: string
  onSelectModel?: (model: string) => void
}) {
  const interactive = Boolean(onSelectModel)
  const ttft = formatMsCell(row.ttftMs)
  const latency = formatMsCell(row.latencyMs)
  const shareRatio = row.sharePercent !== null ? Math.max(0, Math.min(1, row.sharePercent / 100)) : 0

  return (
    <tr
      role="row"
      className={`insights-ranking-row${interactive ? ' insights-ranking-row--interactive' : ''}`}
      onClick={onSelectModel ? () => onSelectModel(row.model) : undefined}
    >
      <td role="cell" className="insights-col-model">
        <div className="insights-model-cell">
          <VendorLogo vendor={row.vendor} size={20} />
          <div className="insights-model-identity">
            {onSelectModel ? (
              <button
                type="button"
                className="insights-model-btn"
                data-ranking-model={row.model}
                aria-label={inspectAria}
                title={row.model}
                onClick={(event) => {
                  event.stopPropagation()
                  onSelectModel(row.model)
                }}
              >
                {row.model}
              </button>
            ) : (
              <span className="insights-model-name" title={row.model}>
                {row.model}
              </span>
            )}
            <span className="insights-vendor-label">{row.vendorLabel}</span>
          </div>
        </div>
      </td>
      <td role="cell" className="insights-col-num" title={exactMetric(row.tokensRaw, 'count', locale)}>
        <span className="insights-num-strong"><MetricText text={formatCount(row.tokensRaw)} /></span>
      </td>
      <td role="cell" className="insights-col-share">
        <div className="insights-share-cell">
          <span className="insights-share-pct">{formatSharePercent(row.sharePercent)}</span>
          <span className="insights-share-track" aria-hidden="true">
            <span
              className="insights-share-fill"
              style={{
                '--share-ratio': shareRatio.toFixed(4),
                backgroundColor: row.rankColor ?? 'var(--prism-violet-dot)',
              } as CSSProperties}
            />
          </span>
        </div>
      </td>
      <td role="cell" className="insights-col-num">
        <span className={`insights-table-delta ${deltaToneClass(row.deltaPercent)}`}>
          {formatDelta(row.deltaPercent, '%')}
        </span>
      </td>
      <td
        role="cell"
        className="insights-col-num insights-col-secondary"
        title={exactMetric(row.requestsRaw, 'count', locale)}
      >
        <MetricText text={formatCount(row.requestsRaw)} />
      </td>
      <td
        role="cell"
        className="insights-col-num insights-col-secondary insights-col-group-start"
      >
        <MetricText text={formatPercent(row.successRate, 1)} />
      </td>
      <td role="cell" className="insights-col-num insights-col-secondary" title={ttft.title}>
        <MetricText text={ttft.text} />
      </td>
      <td role="cell" className="insights-col-num insights-col-secondary" title={latency.title}>
        <MetricText text={latency.text} />
      </td>
      <td role="cell" className="insights-col-num insights-col-secondary insights-col-group-start">
        <MetricText text={formatPercent(row.cacheHitRate, 1)} />
      </td>
      <td
        role="cell"
        className="insights-col-num"
        title={row.costRaw !== null ? exactMetric(row.costRaw, 'currency', locale) : undefined}
      >
        <span className="insights-num-strong">{row.costRaw !== null ? formatFullCurrency(row.costRaw) : '—'}</span>
      </td>
    </tr>
  )
})

export const ModelRankingSection = memo(function ModelRankingSection({
  models,
  loading,
  error,
  onRetry,
  onSelectModel,
}: ModelRankingSectionProps) {
  const { locale, m } = useI18n()
  const [sortState, setSortState] = useState<{ key: RankingSortKey; dir: SortDirection }>({
    key: 'tokens',
    dir: 'desc',
  })
  const [expanded, setExpanded] = useState(false)
  const tableWrapRef = useRef<HTMLDivElement | null>(null)
  const pendingCollapseScrollRef = useRef(false)

  const deferredModels = useDeferredValue(models)
  const deferredSort = useDeferredValue(sortState)
  const activeModels = deferredModels ?? models

  const rows = useMemo(
    () => deriveRankingRows(activeModels, locale),
    [activeModels, locale],
  )
  const sortedRows = useMemo(
    () => sortRankingRows(rows, deferredSort.key, deferredSort.dir),
    [rows, deferredSort.key, deferredSort.dir],
  )
  const hasMoreRows = sortedRows.length > DEFAULT_VISIBLE_ROWS
  const visibleRows = useMemo(
    () => (expanded ? sortedRows : sortedRows.slice(0, DEFAULT_VISIBLE_ROWS)),
    [expanded, sortedRows],
  )

  // 收起前若表头已滚出视口上方，待 DOM 收缩提交后再将表头滚回视口顶部，避免停留在底部空白处。
  useLayoutEffect(() => {
    if (expanded || !pendingCollapseScrollRef.current) return
    pendingCollapseScrollRef.current = false
    const target = tableWrapRef.current
    if (!target || typeof target.scrollIntoView !== 'function') return
    target.scrollIntoView({
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      block: 'start',
    })
  }, [expanded])

  const columns = useMemo<ColumnDef[]>(() => [
    { key: 'model', label: m.insights.colModel, numeric: false, defaultDir: 'asc' },
    { key: 'tokens', label: m.insights.colTokens, numeric: true, defaultDir: 'desc' },
    { key: 'share', label: m.insights.colShare, numeric: true, defaultDir: 'desc' },
    { key: 'delta', label: m.insights.colDelta, numeric: true, defaultDir: 'desc' },
    { key: 'requests', label: m.insights.colRequests, numeric: true, defaultDir: 'desc' },
    { key: 'successRate', label: m.insights.colSuccessRate, numeric: true, defaultDir: 'desc', groupStart: true },
    { key: 'ttftMs', label: m.insights.colTtft, numeric: true, defaultDir: 'asc' },
    { key: 'latencyMs', label: m.insights.colLatency, numeric: true, defaultDir: 'asc' },
    { key: 'cacheHitRate', label: m.insights.colCacheHit, numeric: true, defaultDir: 'desc', groupStart: true },
    { key: 'cost', label: m.insights.colCost, numeric: true, defaultDir: 'desc' },
  ], [m.insights])

  function sortButton({ key, label, numeric, defaultDir }: ColumnDef) {
    const active = sortState.key === key
    return (
      <button
        type="button"
        className={`insights-sort-btn${numeric ? ' insights-sort-btn--num' : ''}${active ? ' is-sorted' : ''}`}
        aria-pressed={numeric ? undefined : active}
        onClick={() => setSortState((prev) => ({
          key,
          dir: prev.key === key ? (prev.dir === 'desc' ? 'asc' : 'desc') : defaultDir,
        }))}
      >
        <span>{label}</span>
        <span className="insights-sort-indicator" aria-hidden="true">
          {active ? (sortState.dir === 'asc' ? '▲' : '▼') : '↕'}
        </span>
      </button>
    )
  }

  function handleToggleExpanded() {
    if (expanded) {
      const top = tableWrapRef.current?.getBoundingClientRect().top ?? 0
      pendingCollapseScrollRef.current = top < 0
      setExpanded(false)
      return
    }
    pendingCollapseScrollRef.current = false
    setExpanded(true)
  }

  return (
    <SpotlightCard className="insights-panel insights-ranking-card" aria-labelledby="insights-ranking-title">
      <div className="insights-panel-head">
        <div className="insights-panel-copy">
          <h2 id="insights-ranking-title">{m.insights.rankingTitle}</h2>
        </div>
        {sortedRows.length > 0 && (
          <div className="insights-ranking-meta">
            <span className="insights-meta-chip">{m.insights.rankingCount(sortedRows.length)}</span>
            <span className="insights-cost-note">{m.insights.costBasisNote}</span>
          </div>
        )}
      </div>

      {error && !models ? (
        <div className="insights-card-empty" role="alert">
          <p className="insights-state-error">{error}</p>
          <button type="button" className="retry-button insights-retry-btn" onClick={onRetry}>
            {m.insights.retryButton}
          </button>
        </div>
      ) : sortedRows.length > 0 ? (
        <>
          <div ref={tableWrapRef} className="insights-table-scroll">
            <table id={RANKING_TABLE_ID} className="insights-ranking-table">
              <caption className="table-caption">{m.insights.rankingCaption}</caption>
              <thead>
                <tr role="row" className="insights-ranking-head-row">
                  {columns.map((col) => {
                    const identity = col.key === 'model'
                    const active = sortState.key === col.key || (identity && sortState.key === 'vendor')
                    const ariaSort = active ? (sortState.dir === 'asc' ? 'ascending' : 'descending') : undefined
                    return (
                      <th
                        key={col.key}
                        scope="col"
                        role="columnheader"
                        aria-sort={ariaSort}
                        className={[col.numeric ? 'insights-col-num' : '', col.groupStart ? 'insights-col-group-start' : '']
                          .filter(Boolean)
                          .join(' ') || undefined}
                      >
                        {identity ? (
                          <div className="insights-identity-sort">
                            {sortButton(col)}
                            <span aria-hidden="true">/</span>
                            {sortButton({ key: 'vendor', label: m.insights.colVendor, numeric: false, defaultDir: 'asc' })}
                          </div>
                        ) : sortButton(col)}
                      </th>
                    )
                  })}
                </tr>
              </thead>
              <tbody className="insights-ranking-body">
                {visibleRows.map((row) => (
                  <RankingTableRow
                    key={row.model}
                    row={row}
                    locale={locale}
                    inspectAria={m.insights.inspectModelAria(row.model)}
                    onSelectModel={onSelectModel}
                  />
                ))}
              </tbody>
            </table>
          </div>
          {hasMoreRows && (
            <div className="insights-ranking-footer">
              <button
                type="button"
                className="insights-ranking-toggle"
                aria-expanded={expanded}
                aria-controls={RANKING_TABLE_ID}
                onClick={handleToggleExpanded}
              >
                <span>
                  {expanded
                    ? m.insights.rankingShowLess
                    : m.insights.rankingShowAll(sortedRows.length)}
                </span>
                <svg
                  className="insights-ranking-toggle-icon"
                  width="14"
                  height="14"
                  viewBox="0 0 16 16"
                  fill="none"
                  aria-hidden="true"
                  focusable="false"
                >
                  <path
                    d={expanded ? 'M3.8 10.2 8 6l4.2 4.2' : 'M3.8 6 8 10.2 12.2 6'}
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
            </div>
          )}
        </>
      ) : !loading && !error && models ? (
        <div className="insights-card-empty">
          <h3>{m.insights.rankingEmptyTitle}</h3>
          <p>{m.insights.rankingEmptyDetail}</p>
        </div>
      ) : (
        <div className="insights-chart-placeholder insights-chart-placeholder--table" aria-hidden="true" />
      )}
    </SpotlightCard>
  )
})
