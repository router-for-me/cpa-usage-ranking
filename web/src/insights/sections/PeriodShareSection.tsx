import { memo, useMemo } from 'react'
import { SpotlightCard } from '../../components/KineticPrimitives'
import { useI18n } from '../../i18n'
import type { InsightsGranularity, InsightsRankBy, ModelsResponse } from '../api'
import { DonutChart } from '../charts/DonutChart'
import { formatMetricValue } from '../charts/theme'
import { derivePeriodShare, formatSharePercent } from '../derive'

export interface PeriodShareSectionProps {
  models: ModelsResponse | null
  granularity: InsightsGranularity
  rankBy: InsightsRankBy
  loading: boolean
  error: string | null
  onRetry: () => void
}

export const PeriodShareSection = memo(function PeriodShareSection({
  models,
  granularity,
  rankBy,
  loading,
  error,
  onRetry,
}: PeriodShareSectionProps) {
  const { locale, m } = useI18n()
  const shareData = useMemo(
    () => derivePeriodShare(models, m.insights.otherLabel),
    [models, m.insights.otherLabel],
  )

  const dataGranularity = models?.granularity ?? granularity
  const dataRankBy = models?.rank_by ?? rankBy
  const metricLabel = dataRankBy === 'requests'
    ? m.insights.metricRequests
    : dataRankBy === 'cost'
      ? m.insights.metricCost
      : m.insights.metricTokens
  const subtitle = dataGranularity === 'week'
    ? m.insights.shareSubWeek(metricLabel)
    : m.insights.shareSubDay(metricLabel)
  const centerValue = formatMetricValue(shareData.totalRaw, shareData.rankBy)
  const animationKey = models ? `${models.granularity}:${models.rank_by}:${models.generated_at}` : 'empty'

  return (
    <SpotlightCard className="insights-panel insights-share-card" aria-labelledby="insights-share-title">
      <div className="insights-panel-head insights-panel-head--compact">
        <div className="insights-panel-copy">
          <h2 id="insights-share-title">{m.insights.shareTitle}</h2>
          <p className="insights-panel-sub">{subtitle}</p>
        </div>
      </div>

      {error && !models ? (
        <div className="insights-card-empty" role="alert">
          <p className="insights-state-error">{error}</p>
          <button type="button" className="retry-button insights-retry-btn" onClick={onRetry}>
            {m.insights.retryButton}
          </button>
        </div>
      ) : shareData.hasAnyData ? (
        <div className="insights-panel-body insights-share-body">
          <p className="sr-only">
            {m.insights.shareSummary(metricLabel, centerValue, shareData.slices[0]?.label ?? null)}
          </p>
          <div className="insights-chart-scope">
            <DonutChart
              slices={shareData.slices}
              rankBy={shareData.rankBy}
              centerLabel={m.insights.shareCenterTotal}
              centerValue={centerValue}
              animationKey={animationKey}
              visualKey={locale}
              ariaLabel={m.insights.shareAria}
            />
            <ul className="insights-share-legend">
              {shareData.slices.map((slice) => (
                <li key={slice.key} className="insights-share-legend-item">
                  <span
                    className="insights-color-dot"
                    style={{ backgroundColor: slice.color }}
                    aria-hidden="true"
                  />
                  <span className="insights-share-legend-name" title={slice.label}>
                    {slice.label}
                  </span>
                  <span className="insights-share-legend-pct">
                    {formatSharePercent(slice.sharePercent)}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      ) : !loading && !error && models ? (
        <div className="insights-card-empty">
          <h3>{m.insights.shareEmptyTitle}</h3>
          <p>{m.insights.shareEmptyDetail}</p>
        </div>
      ) : (
        <div className="insights-chart-placeholder insights-chart-placeholder--donut" aria-hidden="true" />
      )}
    </SpotlightCard>
  )
})
