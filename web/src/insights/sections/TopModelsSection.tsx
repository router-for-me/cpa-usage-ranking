import { memo, useMemo, useRef } from 'react'
import { SpotlightCard } from '../../components/KineticPrimitives'
import { useSlidingIndicator } from '../../hooks/useKineticMotion'
import { useI18n } from '../../i18n'
import type { InsightsGranularity, InsightsRankBy, ModelsResponse } from '../api'
import { StackedBar } from '../charts/StackedBar'
import { deriveTopModelsChartData, type ScaleMode, type ValueMode } from '../derive'

export interface TopModelsSectionProps {
  models: ModelsResponse | null
  granularity: InsightsGranularity
  rankBy: InsightsRankBy
  valueMode: ValueMode
  scaleMode: ScaleMode
  loading: boolean
  error: string | null
  onRankByChange: (rankBy: InsightsRankBy) => void
  onValueModeChange: (mode: ValueMode) => void
  onScaleModeChange: (scale: ScaleMode) => void
  onRetry: () => void
}

const RANK_BY_ORDER: readonly InsightsRankBy[] = ['tokens', 'requests', 'cost']
const VALUE_MODE_ORDER: readonly ValueMode[] = ['value', 'percent']
const SCALE_MODE_ORDER: readonly ScaleMode[] = ['linear', 'log']

export const TopModelsSection = memo(function TopModelsSection({
  models,
  granularity,
  rankBy,
  valueMode,
  scaleMode,
  loading,
  error,
  onRankByChange,
  onValueModeChange,
  onScaleModeChange,
  onRetry,
}: TopModelsSectionProps) {
  const { locale, m } = useI18n()

  const metricRef = useRef<HTMLFieldSetElement | null>(null)
  const metricThumbRef = useRef<HTMLSpanElement | null>(null)
  const modeRef = useRef<HTMLFieldSetElement | null>(null)
  const modeThumbRef = useRef<HTMLSpanElement | null>(null)
  const scaleRef = useRef<HTMLFieldSetElement | null>(null)
  const scaleThumbRef = useRef<HTMLSpanElement | null>(null)

  useSlidingIndicator(metricRef, metricThumbRef, rankBy, locale)
  useSlidingIndicator(modeRef, modeThumbRef, valueMode, locale)
  useSlidingIndicator(scaleRef, scaleThumbRef, scaleMode, locale)

  const chartData = useMemo(
    () => deriveTopModelsChartData(models, valueMode, scaleMode, m.insights.otherLabel),
    [models, valueMode, scaleMode, m.insights.otherLabel],
  )

  const dataGranularity = models?.granularity ?? granularity
  const dataRankBy = models?.rank_by ?? rankBy
  const metricLabels: Record<InsightsRankBy, string> = {
    tokens: m.insights.metricTokens,
    requests: m.insights.metricRequests,
    cost: m.insights.metricCost,
  }
  const modeLabels: Record<ValueMode, string> = {
    value: m.insights.modeValue,
    percent: m.insights.modePercent,
  }
  const scaleLabels: Record<ScaleMode, string> = {
    linear: m.insights.scaleLinear,
    log: m.insights.scaleLog,
  }

  const subtitle = dataGranularity === 'week' ? m.insights.topModelsSubWeek : m.insights.topModelsSubDay
  const hasPartialBucket = chartData.partial.some(Boolean)
  const partialNote = dataGranularity === 'week' ? m.insights.partialBadgeWeek : m.insights.partialBadgeDay
  const inProgressLabel = dataGranularity === 'week' ? m.insights.weekInProgress : m.insights.todayInProgress
  const animationKey = models ? `${models.granularity}:${models.rank_by}:${models.generated_at}` : 'empty'
  const visualKey = `${valueMode}:${scaleMode}:${locale}`
  const topModelName = chartData.series.find((s) => !s.isOther)?.label ?? null

  return (
    <SpotlightCard className="insights-panel insights-top-models-card" aria-labelledby="insights-top-models-title">
      <div className="insights-panel-head">
        <div className="insights-panel-copy">
          <h2 id="insights-top-models-title">{m.insights.topModelsTitle}</h2>
          <p className="insights-panel-sub">{subtitle}</p>
        </div>

        <div className="insights-control-bar">
          <fieldset ref={metricRef} className="insights-segmented" data-control="metric">
            <legend className="sr-only">{m.insights.metricLegend}</legend>
            <span ref={metricThumbRef} className="sliding-thumb insights-seg-thumb" aria-hidden="true" />
            {RANK_BY_ORDER.map((item) => (
              <button
                key={item}
                type="button"
                aria-pressed={rankBy === item}
                onClick={() => onRankByChange(item)}
              >
                {metricLabels[item]}
              </button>
            ))}
          </fieldset>

          <fieldset ref={modeRef} className="insights-segmented" data-control="value-mode">
            <legend className="sr-only">{m.insights.modeLegend}</legend>
            <span ref={modeThumbRef} className="sliding-thumb insights-seg-thumb" aria-hidden="true" />
            {VALUE_MODE_ORDER.map((item) => (
              <button
                key={item}
                type="button"
                aria-pressed={valueMode === item}
                onClick={() => onValueModeChange(item)}
              >
                {modeLabels[item]}
              </button>
            ))}
          </fieldset>

          <fieldset ref={scaleRef} className="insights-segmented" data-control="scale-mode">
            <legend className="sr-only">{m.insights.scaleLegend}</legend>
            <span ref={scaleThumbRef} className="sliding-thumb insights-seg-thumb" aria-hidden="true" />
            {SCALE_MODE_ORDER.map((item) => (
              <button
                key={item}
                type="button"
                aria-pressed={scaleMode === item}
                onClick={() => onScaleModeChange(item)}
              >
                {scaleLabels[item]}
              </button>
            ))}
          </fieldset>
        </div>
      </div>

      {error && (
        <div className="insights-inline-error" role="alert">
          <span>{error}</span>
          <button type="button" className="retry-button insights-retry-btn" onClick={onRetry}>
            {m.insights.retryButton}
          </button>
        </div>
      )}

      {chartData.hasAnyData ? (
        <div className="insights-panel-body">
          <p className="sr-only">
            {m.insights.topModelsSummary(
              metricLabels[dataRankBy],
              chartData.series.length,
              topModelName,
              chartData.hasAnyData,
            )}
          </p>
          {hasPartialBucket && (
            <div className="insights-partial-note">
              <span className="insights-partial-swatch" aria-hidden="true" />
              <span>{partialNote}</span>
            </div>
          )}
          <div className="insights-chart-scope">
            <StackedBar
              chartData={chartData}
              granularity={dataGranularity}
              rankBy={dataRankBy}
              valueMode={valueMode}
              scaleMode={scaleMode}
              animationKey={animationKey}
              visualKey={visualKey}
              inProgressLabel={inProgressLabel}
              totalLabel={m.insights.tooltipTotal}
              ariaLabel={m.insights.topModelsAria}
              legendAriaLabel={m.insights.topModelsLegendAria}
            />
          </div>
        </div>
      ) : !loading && !error && models ? (
        <div className="insights-card-empty">
          <h3>{m.insights.topModelsEmptyTitle}</h3>
          <p>{m.insights.topModelsEmptyDetail}</p>
        </div>
      ) : (
        <div className="insights-chart-placeholder" aria-hidden="true" />
      )}
    </SpotlightCard>
  )
})
