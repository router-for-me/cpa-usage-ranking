import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { SpotlightCard } from '../../components/KineticPrimitives'
import { exactMetric, formatCount } from '../../formatMetrics'
import { useI18n } from '../../i18n'
import type { InsightsGranularity, ModelsResponse } from '../api'
import { TokenCompositionChart } from '../charts/TokenCompositionChart'
import {
  deriveCacheSavingsSummary,
  deriveTokenComposition,
  formatPercent,
} from '../derive'
import type { TokenSegmentKey } from '../palette'

export interface TokenCompositionSectionProps {
  models: ModelsResponse | null
  granularity: InsightsGranularity
  loading: boolean
  error: string | null
  onRetry: () => void
}

function exactSignedCurrency(raw: string, locale: 'en' | 'zh'): string {
  if (raw.startsWith('-')) {
    return `-${exactMetric(raw.slice(1), 'currency', locale)}`
  }
  return exactMetric(raw, 'currency', locale)
}

export const TokenCompositionSection = memo(function TokenCompositionSection({
  models,
  granularity,
  loading,
  error,
  onRetry,
}: TokenCompositionSectionProps) {
  const { locale, m } = useI18n()

  const segmentLabels = useMemo<Record<TokenSegmentKey, string>>(() => ({
    uncachedInput: m.insights.segUncachedInput,
    cacheRead: m.insights.segCacheRead,
    cacheWrite: m.insights.segCacheWrite,
    nonReasoningOutput: m.insights.segNonReasoningOutput,
    reasoning: m.insights.segReasoning,
    other: m.insights.segOther,
  }), [m.insights])

  const chartData = useMemo(
    () => deriveTokenComposition(models, segmentLabels),
    [models, segmentLabels],
  )
  const savings = useMemo(() => deriveCacheSavingsSummary(models), [models])
  const [hintOpen, setHintOpen] = useState(false)
  const hintRef = useRef<HTMLSpanElement | null>(null)
  const isHintOpen = hintOpen && savings.missingCount > 0

  useEffect(() => {
    if (!isHintOpen) return
    const onPointerDown = (event: PointerEvent) => {
      if (hintRef.current && event.target instanceof Node && !hintRef.current.contains(event.target)) {
        setHintOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setHintOpen(false)
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [isHintOpen])

  const dataGranularity = models?.granularity ?? granularity
  const compositionSubtitle = dataGranularity === 'week'
    ? m.insights.compositionSubWeek
    : m.insights.compositionSubDay
  const savingsSubtitle = dataGranularity === 'week'
    ? m.insights.savingsSubWeek
    : m.insights.savingsSubDay
  const hasPartialBucket = chartData.partial.some(Boolean)
  const partialNote = dataGranularity === 'week' ? m.insights.partialBadgeWeek : m.insights.partialBadgeDay
  const inProgressLabel = dataGranularity === 'week' ? m.insights.weekInProgress : m.insights.todayInProgress
  // ⑥ 不随 rank_by 变化，仅在粒度或快照更新时重播入场动画。
  const animationKey = models ? `composition:${models.granularity}:${models.generated_at}` : 'composition:empty'
  const hitRateText = savings.cacheHitRate !== null ? formatPercent(savings.cacheHitRate, 1) : null
  const totalModelsCount = savings.pricedCount + savings.missingCount
  const missingNote = savings.missingCount > 0 ? m.insights.savingsMissingNote(savings.missingCount) : null

  return (
    <section
      className="insights-composition-grid"
      aria-labelledby="insights-composition-title"
    >
      <SpotlightCard className="insights-panel insights-composition-card">
        <div className="insights-panel-head insights-panel-head--compact">
          <div className="insights-panel-copy">
            <h2 id="insights-composition-title">{m.insights.compositionTitle}</h2>
            <p className="insights-panel-sub">{compositionSubtitle}</p>
          </div>
        </div>

        {error && !models ? (
          <div className="insights-card-empty" role="alert">
            <p className="insights-state-error">{error}</p>
            <button type="button" className="retry-button insights-retry-btn" onClick={onRetry}>
              {m.insights.retryButton}
            </button>
          </div>
        ) : chartData.hasAnyData ? (
          <div className="insights-panel-body">
            <p className="sr-only">
              {m.insights.compositionSummary(chartData.hasAnyData, hitRateText, savings.formatted)}
            </p>
            {hasPartialBucket && (
              <div className="insights-partial-note">
                <span className="insights-partial-swatch" aria-hidden="true" />
                <span>{partialNote}</span>
              </div>
            )}
            <div className="insights-chart-scope">
              <TokenCompositionChart
                chartData={chartData}
                granularity={dataGranularity}
                animationKey={animationKey}
                visualKey={locale}
                inProgressLabel={inProgressLabel}
                totalLabel={m.insights.tooltipTotal}
                cacheHitLabel={m.insights.cacheHitRateLabel}
                ariaLabel={m.insights.compositionAria}
                legendAriaLabel={m.insights.compositionLegendAria}
              />
            </div>
          </div>
        ) : !loading && !error && models ? (
          <div className="insights-card-empty">
            <p className="sr-only">
              {m.insights.compositionSummary(false, null, savings.formatted)}
            </p>
            <h3>{m.insights.compositionEmptyTitle}</h3>
            <p>{m.insights.compositionEmptyDetail}</p>
          </div>
        ) : (
          <div className="insights-chart-placeholder" aria-hidden="true" />
        )}
      </SpotlightCard>

      <SpotlightCard
        className="insights-panel insights-savings-card"
        aria-labelledby="insights-savings-title"
      >
        <div className="insights-panel-head insights-panel-head--compact">
          <div className="insights-panel-copy">
            <h2 id="insights-savings-title">{m.insights.savingsTitle}</h2>
            <p className="insights-panel-sub">{savingsSubtitle}</p>
          </div>
        </div>

        {error && !models ? (
          <div className="insights-card-empty">
            <p className="insights-state-error">{error}</p>
            <button type="button" className="retry-button insights-retry-btn" onClick={onRetry}>
              {m.insights.retryButton}
            </button>
          </div>
        ) : models ? (
          <div className="insights-panel-body insights-savings-body">
            <div className="insights-savings-hero">
              <div className="insights-savings-value-row">
                <strong
                  className={`insights-savings-value${savings.totalRaw === null ? ' is-empty' : ''}`}
                  title={savings.totalRaw !== null ? exactSignedCurrency(savings.totalRaw, locale) : undefined}
                >
                  {savings.formatted}
                </strong>

                {missingNote !== null && (
                  <span ref={hintRef} className="insights-savings-hint">
                    <button
                      type="button"
                      className="insights-savings-hint-btn"
                      aria-label={missingNote}
                      aria-expanded={isHintOpen}
                      onClick={() => setHintOpen((open) => !open)}
                      onBlur={() => setHintOpen(false)}
                    >
                      <span className="insights-savings-hint-dot" aria-hidden="true" />
                    </button>
                    <span
                      role="tooltip"
                      className={`insights-savings-hint-tip${isHintOpen ? ' is-open' : ''}`}
                    >
                      {missingNote}
                    </span>
                  </span>
                )}
              </div>

              {!savings.hasModels && (
                <p className="insights-savings-empty-detail">
                  {m.insights.savingsEmptyDetail}
                </p>
              )}
            </div>

            {savings.hasModels && (
              <dl className="insights-savings-stats">
                <div className="insights-savings-stat-row">
                  <dt>{m.insights.savingsPeriodHitRate}</dt>
                  <dd>{formatPercent(savings.cacheHitRate, 1)}</dd>
                </div>
                <div className="insights-savings-stat-row">
                  <dt>{m.insights.savingsCacheReadTokens}</dt>
                  <dd
                    title={
                      savings.cacheReadTotalRaw !== null
                        ? exactMetric(savings.cacheReadTotalRaw, 'count', locale)
                        : undefined
                    }
                  >
                    {savings.cacheReadTotalRaw !== null ? formatCount(savings.cacheReadTotalRaw) : '—'}
                  </dd>
                </div>
                <div className="insights-savings-stat-row">
                  <dt>{m.insights.savingsPricedModels(savings.pricedCount, totalModelsCount)}</dt>
                  <dd className="insights-savings-basis">{m.insights.costBasisNote}</dd>
                </div>
              </dl>
            )}
          </div>
        ) : (
          <div className="insights-chart-placeholder insights-chart-placeholder--donut" aria-hidden="true" />
        )}
      </SpotlightCard>
    </section>
  )
})
