import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { SpotlightCard } from '../../components/KineticPrimitives'
import { exactMetric, formatCount } from '../../formatMetrics'
import { useI18n } from '../../i18n'
import type { InsightsGranularity, ModelsResponse } from '../api'
import { TokenProfileChart } from '../charts/TokenProfileChart'
import {
  deriveCacheSavingsSummary,
  deriveTokenProfile,
  formatSharePercent,
} from '../derive'
import type { TokenProfileMetricKey } from '../palette'
import { ModelLogo } from '../VendorLogo'
import { PeriodRange } from './PeriodRange'

export interface TokenProfileSectionProps {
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

// 窄屏优先在千分位后换行，不拆开三位数字或美分，也不改变复制出的金额。
function wrappableAmount(value: string) {
  return value.split(',').flatMap((group, i) => i === 0 ? [group] : [',', <wbr key={i} />, group])
}

function SavingsMissingHint({ note }: { note: string }) {
  const [pinned, setPinned] = useState(false)
  const [hovered, setHovered] = useState(false)
  const hintRef = useRef<HTMLSpanElement | null>(null)
  const pointerFocusRef = useRef(false)
  const isOpen = pinned || hovered

  useEffect(() => {
    if (!isOpen) return
    const onPointerDown = (event: PointerEvent) => {
      if (hintRef.current && event.target instanceof Node && !hintRef.current.contains(event.target)) {
        setPinned(false)
        setHovered(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setPinned(false)
        setHovered(false)
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [isOpen])

  return (
    <span ref={hintRef} className="insights-savings-hint">
      <button
        type="button"
        className="insights-savings-hint-btn"
        aria-label={note}
        aria-expanded={isOpen}
        onPointerEnter={(event) => {
          if (event.pointerType === 'mouse') {
            setHovered(true)
          }
        }}
        onPointerLeave={(event) => {
          if (event.pointerType === 'mouse') {
            setHovered(false)
          }
        }}
        onPointerDown={() => {
          // 标记指针触发的聚焦，避免同一次点击/轻点先由 onFocus 打开又被 onClick 立刻切关。
          pointerFocusRef.current = true
        }}
        onPointerCancel={() => {
          pointerFocusRef.current = false
        }}
        onFocus={() => {
          if (pointerFocusRef.current) {
            pointerFocusRef.current = false
            return
          }
          setPinned(true)
        }}
        onClick={() => {
          pointerFocusRef.current = false
          if (pinned) {
            setPinned(false)
            setHovered(false)
          } else {
            setPinned(true)
          }
        }}
        onBlur={() => {
          pointerFocusRef.current = false
          setPinned(false)
          setHovered(false)
        }}
      >
        <span className="insights-savings-hint-dot" aria-hidden="true" />
      </button>
      <span
        role="tooltip"
        className={`insights-savings-hint-tip${isOpen ? ' is-open' : ''}`}
      >
        {note}
      </span>
    </span>
  )
}

export const TokenProfileSection = memo(function TokenProfileSection({
  models,
  granularity,
  loading,
  error,
  onRetry,
}: TokenProfileSectionProps) {
  const { locale, m } = useI18n()

  const metricLabels = useMemo<Record<TokenProfileMetricKey, string>>(() => ({
    cacheHitRate: m.insights.tokenProfileCacheHit,
    avgTokensPerRequest: m.insights.tokenProfileAvgTokens,
    outputInputRatio: m.insights.tokenProfileOutputInput,
    reasoningOutputRatio: m.insights.tokenProfileReasoningOutput,
  }), [m.insights])

  const profileData = useMemo(() => deriveTokenProfile(models), [models])
  const savings = useMemo(() => deriveCacheSavingsSummary(models), [models])
  const { usage } = savings

  const dataGranularity = models?.granularity ?? granularity
  const inProgressLabel = dataGranularity === 'week'
    ? m.insights.weekInProgress
    : m.insights.todayInProgress
  // ⑥ 不随 rank_by 变化，仅在粒度或快照更新时重播入场动画。
  const animationKey = models ? `profile:${models.granularity}:${models.generated_at}` : 'profile:empty'
  const missingNote = savings.missingCount > 0 ? m.insights.savingsMissingNote(savings.missingCount) : null

  return (
    <section
      className="insights-composition-grid"
      aria-labelledby="insights-profile-title"
    >
      <SpotlightCard className="insights-panel insights-profile-card">
        <div className="insights-panel-head insights-panel-head--compact">
          <div className="insights-panel-copy">
            <h2 id="insights-profile-title">{m.insights.tokenProfileTitle}</h2>
          </div>
        </div>

        {error && !models ? (
          <div className="insights-card-empty" role="alert">
            <p className="insights-state-error">{error}</p>
            <button type="button" className="retry-button insights-retry-btn" onClick={onRetry}>
              {m.insights.retryButton}
            </button>
          </div>
        ) : profileData.hasAnyData ? (
          <div className="insights-panel-body">
            <div className="insights-profile-grid">
              {profileData.metrics.map((metric) => {
                const label = metricLabels[metric.key]
                const exactTitle = metric.kind === 'count' && metric.periodExactRaw !== null
                  ? exactMetric(metric.periodExactRaw, 'count', locale)
                  : undefined
                return (
                  <article
                    key={metric.key}
                    className="insights-profile-tile"
                    data-profile-metric={metric.key}
                  >
                    <div className="insights-profile-head">
                      <h3 className="insights-profile-label">{label}</h3>
                      <strong
                        className={`insights-profile-value${metric.periodValue === null ? ' is-empty' : ''}`}
                        title={exactTitle}
                      >
                        {metric.periodFormatted}
                      </strong>
                    </div>
                    <p className="sr-only">
                      {m.insights.tokenProfileMetricSummary(label, metric.periodFormatted)}
                    </p>
                    <TokenProfileChart
                      starts={profileData.starts}
                      partial={profileData.partial}
                      metric={metric}
                      granularity={dataGranularity}
                      animationKey={animationKey}
                      visualKey={locale}
                      label={label}
                      inProgressLabel={inProgressLabel}
                      ariaLabel={m.insights.tokenProfileChartAria(label)}
                    />
                  </article>
                )
              })}
            </div>
          </div>
        ) : !loading && !error && models ? (
          <div className="insights-card-empty">
            <h3>{m.insights.tokenProfileEmptyTitle}</h3>
            <p>{m.insights.tokenProfileEmptyDetail}</p>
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
            <h2 id="insights-savings-title">
              {m.insights.savingsTitle} <small>{m.insights.savingsEstimate}</small>
            </h2>
          </div>
          <PeriodRange models={models} />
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
              <div className="insights-savings-summary">
                <div className="insights-savings-value-row">
                  <strong
                    className={`insights-savings-value${savings.totalRaw === null ? ' is-empty' : ''}`}
                    title={savings.totalRaw !== null ? exactSignedCurrency(savings.totalRaw, locale) : undefined}
                  >
                    {wrappableAmount(savings.formatted)}
                  </strong>
                  {missingNote !== null && <SavingsMissingHint note={missingNote} />}
                </div>
                {usage && (
                  <dl className="insights-savings-tokens">
                    <dt>{m.insights.savingsReadTokens}</dt>
                    <dd title={exactMetric(usage.cacheReadTokens, 'count', locale)}>
                      {formatCount(usage.cacheReadTokens)}
                    </dd>
                    <dt>{m.insights.savingsTotalTokens}</dt>
                    <dd title={exactMetric(usage.totalTokens, 'count', locale)}>
                      {formatCount(usage.totalTokens)}
                    </dd>
                  </dl>
                )}
              </div>
              {usage && (
                <dl className="insights-savings-share">
                  <dt>{m.insights.savingsReadShare}</dt>
                  <dd>
                    <svg viewBox="0 0 72 72" fill="none" strokeWidth="5.5" aria-hidden="true">
                      <circle cx="36" cy="36" r="32" stroke="var(--surface-soft)" />
                      <circle
                        cx="36" cy="36" r="32" stroke="var(--success)"
                        pathLength="100" strokeDasharray={`${usage.readSharePercent} 100`}
                      />
                    </svg>
                    {formatSharePercent(usage.readSharePercent)}
                  </dd>
                </dl>
              )}
            </div>
            {savings.totalRaw === null && (
              <p className="insights-savings-empty-detail">{m.insights.savingsEmptyDetail}</p>
            )}

            {savings.topSavers.length > 0 && (
              <div className="insights-top-savers">
                <h3 className="insights-top-savers-title">{m.insights.savingsTopSaversTitle}</h3>
                {/* 4 个及以上时把行间距拉开，填满与左侧 ⑥ 等高的卡片；条目较少时保持紧凑。 */}
                <ol
                  className={`insights-top-savers-list${savings.topSavers.length >= 4 ? ' insights-top-savers-list--spread' : ''}`}
                >
                  {savings.topSavers.map((item) => (
                    <li key={item.model} className="insights-top-saver-item">
                      <div className="insights-top-saver-row">
                        <ModelLogo model={item.model} locale={locale} />
                        <span className="insights-top-saver-name" title={item.model}>
                          {item.model}
                        </span>
                        <span
                          className="insights-top-saver-amount"
                          title={exactMetric(item.rawValue, 'currency', locale)}
                        >
                          {item.formatted}
                        </span>
                        <span className="insights-top-saver-pct">
                          {formatSharePercent(item.sharePercent)}
                        </span>
                      </div>
                      <span className="insights-top-saver-track" aria-hidden="true">
                        <span
                          className="insights-top-saver-fill"
                          style={{
                            width: `${item.sharePercent}%`,
                            backgroundColor: item.color,
                          }}
                        />
                      </span>
                    </li>
                  ))}
                </ol>
              </div>
            )}
          </div>
        ) : (
          <div className="insights-chart-placeholder insights-chart-placeholder--donut" aria-hidden="true" />
        )}
      </SpotlightCard>
    </section>
  )
})
