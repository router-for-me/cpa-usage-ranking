import { memo, useMemo } from 'react'
import { SpotlightCard } from '../../components/KineticPrimitives'
import { exactMetric, formatCount, formatCurrency } from '../../formatMetrics'
import { useI18n, type Locale } from '../../i18n'
import type { OverviewResponse } from '../api'
import { Sparkline } from '../charts/LineChart'
import { deriveOverviewKpis, formatDelta, type KpiMetric } from '../derive'

export interface KpiSectionProps {
  overview: OverviewResponse | null
  generatedAt: string | null
  loading: boolean
  error: string | null
  onRetry: () => void
}

interface KpiCardSpec {
  id: string
  label: string
  metric: KpiMetric
  kind: 'count' | 'currency' | 'percent'
  color: string
  size: 'large' | 'compact'
}

function formatUtcDay(day: string, locale: Locale, relativeTo?: string | null): string {
  const date = new Date(`${day}T00:00:00Z`)
  if (!Number.isFinite(date.getTime())) return day
  const includeYear = day.slice(0, 4) !== relativeTo?.slice(0, 4)
  if (locale === 'zh') {
    const year = includeYear ? `${date.getUTCFullYear()} 年 ` : ''
    return `${year}${date.getUTCMonth() + 1} 月 ${date.getUTCDate()} 日`
  }
  return date.toLocaleDateString('en-US', {
    timeZone: 'UTC', year: includeYear ? 'numeric' : undefined, month: 'short', day: 'numeric',
  })
}

function UpdatedTime({ generatedAt, basisDate }: { generatedAt: string; basisDate: string | null }) {
  const { locale, m } = useI18n()
  const instant = new Date(generatedAt)
  if (!Number.isFinite(instant.getTime())) return null
  const iso = instant.toISOString()
  const day = iso.slice(0, 10)
  const time = iso.slice(11, 19)
  return (
    <time className="insights-updated-time" dateTime={generatedAt} title={`${day} ${time} UTC`}>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
        <circle cx="12" cy="12" r="9" />
        <path d="M12 7v5l3 2" />
      </svg>
      <span aria-hidden="true">{m.insights.updatedAt(formatUtcDay(day, locale, basisDate), time.slice(0, 5))}</span>
      <span className="sr-only">{m.insights.updatedAt(day, time)}</span>
    </time>
  )
}

function formatKpiValue(raw: string | null, kind: KpiCardSpec['kind']): string {
  if (raw === null) return '—'
  if (kind === 'currency') return formatCurrency(raw)
  if (kind === 'percent') return `${raw}%`
  return formatCount(raw)
}

function deltaTone(delta: number | null): 'up' | 'down' | 'flat' {
  if (delta === null || delta === 0) return 'flat'
  return delta > 0 ? 'up' : 'down'
}

export const KpiSection = memo(function KpiSection({
  overview,
  generatedAt,
  loading,
  error,
  onRetry,
}: KpiSectionProps) {
  const { locale, m } = useI18n()
  const kpis = useMemo(() => deriveOverviewKpis(overview), [overview])

  const cards = useMemo<KpiCardSpec[]>(() => [
    { id: 'tokens', label: m.insights.kpiTokens, metric: kpis.tokens, kind: 'count', color: '#7c3aed', size: 'large' },
    { id: 'cost', label: m.insights.kpiCost, metric: kpis.cost, kind: 'currency', color: '#f05228', size: 'large' },
    { id: 'models', label: m.insights.kpiModels, metric: kpis.models, kind: 'count', color: '#3b82f6', size: 'compact' },
    { id: 'requests', label: m.insights.kpiRequests, metric: kpis.requests, kind: 'count', color: '#06b6d4', size: 'compact' },
    { id: 'successRate', label: m.insights.kpiSuccessRate, metric: kpis.successRate, kind: 'percent', color: '#10b981', size: 'compact' },
  ], [kpis, m.insights])

  const animationKey = overview ? `overview:${overview.generated_at}` : 'overview:empty'
  const basisDate = cards.some(({ metric }) => metric.yesterdayRaw !== null) ? kpis.yesterdayDate : null
  const comparisonDate = cards.some(({ metric }) => metric.delta !== null) ? kpis.dayBeforeDate : null

  return (
    <section className="insights-kpi-section" aria-label={m.insights.kpiSectionAria}>
      <div className="insights-kpi-meta">
        <div className="insights-kpi-basis">
          {basisDate ? (
            <time dateTime={basisDate}>{m.insights.kpiDate(formatUtcDay(basisDate, locale))}</time>
          ) : m.insights.kpiBasisEmpty}
          {comparisonDate && (
            <span>{m.insights.kpiComparison(formatUtcDay(comparisonDate, locale, basisDate))}</span>
          )}
        </div>
        {generatedAt && <UpdatedTime generatedAt={generatedAt} basisDate={basisDate} />}
      </div>

      {error && !overview ? (
        <SpotlightCard className="insights-panel insights-card-state" role="alert">
          <p className="insights-state-error">{error}</p>
          <button type="button" className="retry-button insights-retry-btn" onClick={onRetry}>
            {m.insights.retryButton}
          </button>
        </SpotlightCard>
      ) : !loading && !error && overview && !kpis.hasAnyData ? (
        <SpotlightCard className="insights-panel insights-card-state insights-kpi-empty">
          <p className="insights-empty-detail">{m.insights.kpiEmpty}</p>
        </SpotlightCard>
      ) : (
        <div className="insights-kpi-grid">
          {cards.map((card) => {
            const valueText = formatKpiValue(card.metric.yesterdayRaw, card.kind)
            const exactTitle = card.metric.yesterdayRaw !== null
              ? exactMetric(card.metric.yesterdayRaw, card.kind, locale)
              : undefined
            const deltaText = formatDelta(card.metric.delta, card.metric.deltaUnit)
            const tone = deltaTone(card.metric.delta)
            const hasSparkPoints = card.metric.sparkline.some((v) => v !== null)
            const todayText = card.metric.todayRaw !== null
              ? formatKpiValue(card.metric.todayRaw, card.kind)
              : null
            const compact = card.size === 'compact'

            return (
              <SpotlightCard
                key={card.id}
                className={`insights-kpi-card insights-kpi-card--${card.size}`}
                data-kpi={card.id}
              >
                <div className="insights-kpi-head">
                  <span className="insights-kpi-label">{card.label}</span>
                  <span className={`insights-delta insights-delta--${tone}`}>
                    {tone === 'up' && <span aria-hidden="true">▲ </span>}
                    {tone === 'down' && <span aria-hidden="true">▼ </span>}
                    {deltaText}
                  </span>
                </div>

                <div className="insights-kpi-value-row">
                  <strong className="insights-kpi-value" title={exactTitle}>
                    {valueText}
                  </strong>
                  {hasSparkPoints && (
                    <Sparkline
                      labels={kpis.sparklineDates}
                      values={card.metric.sparkline}
                      color={card.color}
                      animationKey={animationKey}
                      ariaLabel={m.insights.kpiSparklineAria(card.label)}
                    />
                  )}
                </div>

                {todayText !== null && (
                  <p className="insights-kpi-today">
                    <span className="insights-kpi-today-text" aria-hidden={compact || undefined}>
                      <span className="insights-kpi-today-prefix">
                        {compact ? `${m.insights.kpiTodayShort} ` : m.insights.kpiTodayPrefix}
                      </span>
                      <strong
                        className="insights-kpi-today-value"
                        title={exactMetric(card.metric.todayRaw, card.kind, locale)}
                      >
                        {todayText}
                      </strong>
                    </span>
                    {compact && (
                      <span className="sr-only">{m.insights.kpiTodayPrefix}{todayText}</span>
                    )}
                  </p>
                )}
              </SpotlightCard>
            )
          })}
        </div>
      )}
    </section>
  )
})
