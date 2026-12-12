import { memo, useDeferredValue, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { SpotlightCard } from '../../components/KineticPrimitives'
import { exactMetric, formatCount, formatCurrency } from '../../formatMetrics'
import { useI18n } from '../../i18n'
import type { InsightsGranularity, ModelsResponse } from '../api'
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

export interface ModelRankingSectionProps {
  models: ModelsResponse | null
  granularity: InsightsGranularity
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
}

const DEFAULT_VISIBLE_ROWS = 10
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
  const vendorStyle = {
    '--vendor-color': row.vendor.color,
    '--vendor-soft': row.vendor.soft,
    '--vendor-border': row.vendor.border,
  } as CSSProperties

  return (
    <tr
      role="row"
      className={`insights-ranking-row${interactive ? ' insights-ranking-row--interactive' : ''}`}
      onClick={onSelectModel ? () => onSelectModel(row.model) : undefined}
    >
      <td role="cell" className="insights-col-model">
        <div className="insights-model-cell">
          <span
            className="insights-color-dot"
            style={{ backgroundColor: row.rankColor ?? '#cbd5e1' }}
            aria-hidden="true"
          />
          {onSelectModel ? (
            <button
              type="button"
              className="insights-model-btn"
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
        </div>
      </td>
      <td role="cell" className="insights-col-vendor">
        <span className="insights-vendor-pill" style={vendorStyle}>
          {row.vendorLabel}
        </span>
      </td>
      <td role="cell" className="insights-col-num" title={exactMetric(row.tokensRaw, 'count', locale)}>
        <span className="insights-num-strong">{formatCount(row.tokensRaw)}</span>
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
      <td role="cell" className="insights-col-num" title={exactMetric(row.requestsRaw, 'count', locale)}>
        {formatCount(row.requestsRaw)}
      </td>
      <td role="cell" className="insights-col-num">
        {formatPercent(row.successRate, 1)}
      </td>
      <td role="cell" className="insights-col-num" title={ttft.title}>
        {ttft.text}
      </td>
      <td role="cell" className="insights-col-num" title={latency.title}>
        {latency.text}
      </td>
      <td role="cell" className="insights-col-num">
        {formatPercent(row.cacheHitRate, 1)}
      </td>
      <td
        role="cell"
        className="insights-col-num"
        title={row.costRaw !== null ? exactMetric(row.costRaw, 'currency', locale) : undefined}
      >
        {row.costRaw !== null ? formatCurrency(row.costRaw) : '—'}
      </td>
    </tr>
  )
})

export const ModelRankingSection = memo(function ModelRankingSection({
  models,
  granularity,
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
    { key: 'vendor', label: m.insights.colVendor, numeric: false, defaultDir: 'asc' },
    { key: 'tokens', label: m.insights.colTokens, numeric: true, defaultDir: 'desc' },
    { key: 'share', label: m.insights.colShare, numeric: true, defaultDir: 'desc' },
    { key: 'delta', label: m.insights.colDelta, numeric: true, defaultDir: 'desc' },
    { key: 'requests', label: m.insights.colRequests, numeric: true, defaultDir: 'desc' },
    { key: 'successRate', label: m.insights.colSuccessRate, numeric: true, defaultDir: 'desc' },
    { key: 'ttftMs', label: m.insights.colTtft, numeric: true, defaultDir: 'asc' },
    { key: 'latencyMs', label: m.insights.colLatency, numeric: true, defaultDir: 'asc' },
    { key: 'cacheHitRate', label: m.insights.colCacheHit, numeric: true, defaultDir: 'desc' },
    { key: 'cost', label: m.insights.colCost, numeric: true, defaultDir: 'desc' },
  ], [m.insights])

  function handleSort(column: ColumnDef) {
    setSortState((prev) => (
      prev.key === column.key
        ? { key: column.key, dir: prev.dir === 'desc' ? 'asc' : 'desc' }
        : { key: column.key, dir: column.defaultDir }
    ))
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

  const dataGranularity = activeModels?.granularity ?? granularity
  const subtitle = dataGranularity === 'week' ? m.insights.rankingSubWeek : m.insights.rankingSubDay

  return (
    <SpotlightCard className="insights-panel insights-ranking-card" aria-labelledby="insights-ranking-title">
      <div className="insights-panel-head">
        <div className="insights-panel-copy">
          <h2 id="insights-ranking-title">{m.insights.rankingTitle}</h2>
          <p className="insights-panel-sub">{subtitle}</p>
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
                    const active = sortState.key === col.key
                    const ariaSort = active ? (sortState.dir === 'asc' ? 'ascending' : 'descending') : 'none'
                    return (
                      <th
                        key={col.key}
                        scope="col"
                        role="columnheader"
                        aria-sort={ariaSort}
                        className={col.numeric ? 'insights-col-num' : undefined}
                      >
                        <button
                          type="button"
                          className={`insights-sort-btn${col.numeric ? ' insights-sort-btn--num' : ''}${active ? ' is-sorted' : ''}`}
                          onClick={() => handleSort(col)}
                        >
                          <span>{col.label}</span>
                          <span className="insights-sort-indicator" aria-hidden="true">
                            {active ? (sortState.dir === 'asc' ? '▲' : '▼') : '↕'}
                          </span>
                        </button>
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
