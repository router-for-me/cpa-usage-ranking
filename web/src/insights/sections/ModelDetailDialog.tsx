import { useEffect, useLayoutEffect, useMemo, useRef, type CSSProperties } from 'react'
import { CloseIcon } from '../../components/BoardIcons'
import { SpotlightCard } from '../../components/KineticPrimitives'
import { exactMetric, formatCount } from '../../formatMetrics'
import { useSlidingIndicator } from '../../hooks/useKineticMotion'
import { useI18n } from '../../i18n'
import type { InsightsGranularity } from '../api'
import { DonutChart } from '../charts/DonutChart'
import {
  ModelLatencyLineChart,
  ModelSuccessRateLineChart,
  ModelTokensBarChart,
} from '../charts/ModelDetailCharts'
import {
  deriveModelDetailData,
  formatDelta,
  formatSharePercent,
  type ModelDetailKpiItem,
} from '../derive'
import type { TokenSegmentKey } from '../palette'
import { useInsightsModelDetail } from '../useInsightsData'
import { classifyModelVendor, formatVendorLabel } from '../vendors'

const GRANULARITY_ORDER: readonly InsightsGranularity[] = ['day', 'week']

export interface ModelDetailDialogProps {
  model: string
  granularity: InsightsGranularity
  active?: boolean
  onGranularityChange: (granularity: InsightsGranularity) => void
  onClose: () => void
}

function kpiDeltaTone(item: ModelDetailKpiItem): 'up' | 'down' | 'flat' {
  if (item.delta === null || item.delta === 0) return 'flat'
  if (item.lowerIsBetter) {
    return item.delta < 0 ? 'up' : 'down'
  }
  return item.delta > 0 ? 'up' : 'down'
}

function findRankingRowButton(modelName: string): HTMLButtonElement | null {
  const buttons = document.querySelectorAll<HTMLButtonElement>('button[data-ranking-model]')
  for (const button of buttons) {
    if (button.dataset.rankingModel === modelName) {
      return button
    }
  }
  return null
}

function findActiveGranularityButton(): HTMLButtonElement | null {
  return document.querySelector<HTMLButtonElement>(
    '.insights-shell[data-active="true"] .insights-granularity-control button[aria-pressed="true"]',
  )
}

export function ModelDetailDialog({
  model,
  granularity,
  active = true,
  onGranularityChange,
  onClose,
}: ModelDetailDialogProps) {
  const { locale, m } = useI18n()
  const dialogRef = useRef<HTMLDialogElement | null>(null)
  const closeBtnRef = useRef<HTMLButtonElement | null>(null)
  const granularityRef = useRef<HTMLFieldSetElement | null>(null)
  const granularityThumbRef = useRef<HTMLSpanElement | null>(null)
  const openedModelRef = useRef(model)

  const detailResult = useInsightsModelDetail(model, granularity, active)
  const detail = detailResult.data

  // 弹窗粒度高亮与页面当前选中粒度保持一致，避免列表成功但详情失败时两者错位。
  const dataGranularity: InsightsGranularity = detail?.granularity ?? granularity
  const isSwitching = Boolean(detailResult.loading && detail && detail.granularity !== granularity)

  useSlidingIndicator(granularityRef, granularityThumbRef, granularity, locale)

  // 沿用 #37 弹窗做法：在绘制前同步 showModal() 消除打开闪烁；关闭时优先将焦点还回排行表对应行，
  // 若切换粒度后原行已消失，则落到页面当前选中的粒度按钮，避免焦点丢失到 body。
  useLayoutEffect(() => {
    const element = dialogRef.current
    if (!element) return
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const openedModel = openedModelRef.current
    if (!element.open) element.showModal()
    closeBtnRef.current?.focus({ preventScroll: true })
    return () => {
      if (element.open) element.close()
      const rowButton = findRankingRowButton(openedModel)
      const activeGranularityBtn = findActiveGranularityButton()
      const focusTarget = rowButton && rowButton.isConnected
        ? rowButton
        : activeGranularityBtn && activeGranularityBtn.isConnected
          ? activeGranularityBtn
          : trigger && trigger !== document.body && trigger.isConnected
            ? trigger
            : null
      if (focusTarget) {
        focusTarget.focus({ preventScroll: true })
      }
    }
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  const segmentLabels = useMemo<Record<TokenSegmentKey, string>>(() => ({
    uncachedInput: m.insights.segUncachedInput,
    cacheRead: m.insights.segCacheRead,
    cacheWrite: m.insights.segCacheWrite,
    nonReasoningOutput: m.insights.segNonReasoningOutput,
    reasoning: m.insights.segReasoning,
    other: m.insights.segOther,
  }), [m.insights])

  const derived = useMemo(
    () => deriveModelDetailData(detail, segmentLabels),
    [detail, segmentLabels],
  )
  // 按指标 id 取 KPI 文本，避免 KPI 展示顺序调整后读屏摘要取错指标。
  const kpiText = (id: ModelDetailKpiItem['id']): string =>
    derived?.kpis.find((item) => item.id === id)?.formatted ?? '—'

  const displayModel = detail?.model ?? model
  const vendor = useMemo(() => classifyModelVendor(displayModel), [displayModel])
  const vendorLabel = formatVendorLabel(vendor, locale)
  const vendorStyle = {
    '--vendor-color': vendor.color,
    '--vendor-soft': vendor.soft,
    '--vendor-border': vendor.border,
  } as CSSProperties

  const granularityLabels: Record<InsightsGranularity, string> = {
    day: m.insights.range30d,
    week: m.insights.rangeAll,
  }

  const kpiLabels: Record<ModelDetailKpiItem['id'], string> = {
    tokens: m.insights.modelDialogKpiTokens,
    requests: m.insights.modelDialogKpiRequests,
    successRate: m.insights.modelDialogKpiSuccessRate,
    ttft: m.insights.modelDialogKpiTtft,
    latency: m.insights.modelDialogKpiLatency,
    cost: m.insights.modelDialogKpiCost,
  }

  const periodSub = dataGranularity === 'week'
    ? m.insights.modelDialogSubWeek
    : m.insights.modelDialogSubDay
  const inProgressLabel = dataGranularity === 'week'
    ? m.insights.weekInProgress
    : m.insights.todayInProgress
  const partialNote = dataGranularity === 'week'
    ? m.insights.partialBadgeWeek
    : m.insights.partialBadgeDay
  const animationKey = detail
    ? `detail:${detail.model}:${detail.granularity}:${detail.generated_at}`
    : `detail:${model}:empty`

  const topCompositionSlice = useMemo(() => {
    if (!derived || derived.compositionDonut.slices.length === 0) return null
    let best = derived.compositionDonut.slices[0]
    for (const slice of derived.compositionDonut.slices) {
      if (slice.sharePercent > best.sharePercent) best = slice
    }
    return best
  }, [derived])

  return (
    <dialog
      ref={dialogRef}
      className="insights-model-dialog"
      aria-labelledby="insights-model-dialog-title"
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <SpotlightCard className="insights-model-dialog-panel">
        <div className="insights-model-dialog-header">
          <div className="insights-model-dialog-identity">
            <div className="insights-model-dialog-title-row">
              <span className="insights-vendor-pill" style={vendorStyle}>
                {vendorLabel}
              </span>
              <h2 id="insights-model-dialog-title" className="insights-model-dialog-title" title={displayModel}>
                {displayModel}
              </h2>
            </div>
            <div className="insights-model-dialog-meta">
              <span>{periodSub}</span>
              {detail?.first_seen && (
                <span className="insights-meta-chip">
                  {m.insights.modelDialogFirstSeen(detail.first_seen)}
                </span>
              )}
            </div>
          </div>

          <div className="insights-model-dialog-controls">
            <fieldset ref={granularityRef} className="insights-segmented insights-dialog-granularity">
              <legend className="sr-only">{m.insights.granularityLegend}</legend>
              <span ref={granularityThumbRef} className="sliding-thumb insights-seg-thumb" aria-hidden="true" />
              {GRANULARITY_ORDER.map((item) => (
                <button
                  key={item}
                  type="button"
                  aria-pressed={granularity === item}
                  onClick={() => {
                    if (item === granularity) {
                      if (detailResult.error) {
                        detailResult.retry()
                      }
                      return
                    }
                    onGranularityChange(item)
                  }}
                >
                  {granularityLabels[item]}
                </button>
              ))}
            </fieldset>

            <button
              ref={closeBtnRef}
              type="button"
              className="inspector-icon-btn inspector-close-btn"
              aria-label={m.insights.modelDialogCloseAria}
              onClick={onClose}
            >
              <CloseIcon />
            </button>
          </div>
        </div>

        <div
          className="insights-model-dialog-scroll"
          aria-busy={detailResult.loading}
          data-switching={isSwitching ? 'true' : undefined}
        >
          {detailResult.notFound ? (
            <div className="insights-card-empty insights-dialog-state">
              <h3>{m.insights.modelDialogNotFoundTitle}</h3>
              <p>{m.insights.modelDialogNotFoundDetail(model)}</p>
            </div>
          ) : detailResult.error && !detail ? (
            <div className="insights-card-empty insights-dialog-state" role="alert">
              <p className="insights-state-error">{detailResult.error}</p>
              <button
                type="button"
                className="retry-button insights-retry-btn"
                onClick={detailResult.retry}
              >
                {m.insights.retryButton}
              </button>
            </div>
          ) : detail && derived ? (
            <>
              {detailResult.error && (
                <div className="insights-inline-error insights-dialog-inline-error" role="alert">
                  <span>{detailResult.error}</span>
                  <button
                    type="button"
                    className="retry-button insights-retry-btn"
                    onClick={detailResult.retry}
                  >
                    {m.insights.retryButton}
                  </button>
                </div>
              )}

              <section
                className="insights-model-kpi-grid"
                aria-label={m.insights.modelDialogKpiSectionAria}
              >
                {derived.kpis.map((item) => {
                  const tone = kpiDeltaTone(item)
                  const exactTitle = item.exactKind === 'durationMs'
                    ? item.exactMs != null ? `${item.exactMs.toFixed(1)} ms` : undefined
                    : item.exactRaw !== null && (item.exactKind === 'count' || item.exactKind === 'currency')
                      ? exactMetric(item.exactRaw, item.exactKind, locale)
                      : undefined
                  const showDelta = derived.hasPrevious && item.delta !== null

                  return (
                    <div key={item.id} className="insights-model-kpi-card" data-detail-kpi={item.id}>
                      <div className="insights-kpi-head">
                        <span className="insights-kpi-label">{kpiLabels[item.id]}</span>
                        {showDelta && (
                          <span className={`insights-delta insights-delta--${tone}`}>
                            {item.delta! > 0 && <span aria-hidden="true">▲ </span>}
                            {item.delta! < 0 && <span aria-hidden="true">▼ </span>}
                            {formatDelta(item.delta, item.deltaUnit)}
                          </span>
                        )}
                      </div>
                      <strong className="insights-model-kpi-value" title={exactTitle}>
                        {item.formatted}
                      </strong>
                    </div>
                  )
                })}
              </section>

              <div className="insights-model-charts-grid">
                {/* 1. Tokens 柱状图 */}
                <section className="insights-model-chart-card" aria-labelledby="model-detail-tokens-title">
                  <div className="insights-model-chart-head">
                    <div>
                      <h3 id="model-detail-tokens-title">{m.insights.modelDialogTokensTitle}</h3>
                      <p className="insights-panel-sub">
                        {dataGranularity === 'week'
                          ? m.insights.modelDialogTokensSubWeek
                          : m.insights.modelDialogTokensSubDay}
                      </p>
                    </div>
                    {derived.tokensChart.hasAnyData && derived.tokensChart.partial.some(Boolean) && (
                      <span className="insights-partial-note insights-partial-note--compact">
                        <span className="insights-partial-swatch" aria-hidden="true" />
                        <span>{partialNote}</span>
                      </span>
                    )}
                  </div>
                  <p className="sr-only">
                    {m.insights.modelDialogTokensSummary(
                      displayModel,
                      kpiText('tokens'),
                      derived.tokensChart.hasAnyData,
                    )}
                  </p>
                  {derived.tokensChart.hasAnyData ? (
                    <ModelTokensBarChart
                      series={derived.tokensChart}
                      granularity={dataGranularity}
                      animationKey={animationKey}
                      visualKey={locale}
                      metricLabel={m.insights.metricTokens}
                      inProgressLabel={inProgressLabel}
                      ariaLabel={m.insights.modelDialogTokensAria(displayModel)}
                    />
                  ) : (
                    <p className="insights-detail-chart-empty">{m.insights.modelDialogChartEmpty}</p>
                  )}
                </section>

                {/* 2. Token 构成环形图（本期完整日合计，口径同 ⑥） */}
                <section className="insights-model-chart-card" aria-labelledby="model-detail-comp-title">
                  <div className="insights-model-chart-head">
                    <div>
                      <h3 id="model-detail-comp-title">{m.insights.modelDialogCompositionTitle}</h3>
                      <p className="insights-panel-sub">{m.insights.modelDialogCompositionSub}</p>
                    </div>
                  </div>
                  <p className="sr-only">
                    {m.insights.modelDialogCompositionSummary(
                      displayModel,
                      kpiText('tokens'),
                      topCompositionSlice?.label ?? null,
                    )}
                  </p>
                  {derived.compositionDonut.hasAnyData ? (
                    <div className="insights-detail-donut-layout">
                      <DonutChart
                        slices={derived.compositionDonut.slices}
                        rankBy="tokens"
                        centerLabel={m.insights.shareCenterTotal}
                        centerValue={
                          derived.compositionDonut.totalRaw !== null
                            ? formatCount(derived.compositionDonut.totalRaw)
                            : '—'
                        }
                        animationKey={animationKey}
                        visualKey={locale}
                        ariaLabel={m.insights.modelDialogCompositionAria(displayModel)}
                      />
                      <ul className="insights-share-legend insights-detail-donut-legend">
                        {derived.compositionDonut.slices.map((slice) => (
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
                  ) : (
                    <p className="insights-detail-chart-empty">{m.insights.modelDialogChartEmpty}</p>
                  )}
                </section>

                {/* 3. TTFT 与延迟折线 */}
                <section className="insights-model-chart-card" aria-labelledby="model-detail-latency-title">
                  <div className="insights-model-chart-head">
                    <div>
                      <h3 id="model-detail-latency-title">{m.insights.modelDialogLatencyTitle}</h3>
                      <p className="insights-panel-sub">
                        {dataGranularity === 'week'
                          ? m.insights.modelDialogLatencySubWeek
                          : m.insights.modelDialogLatencySubDay}
                      </p>
                    </div>
                  </div>
                  <p className="sr-only">
                    {m.insights.modelDialogLatencySummary(
                      displayModel,
                      kpiText('ttft'),
                      kpiText('latency'),
                      derived.latencyChart.hasAnyData,
                    )}
                  </p>
                  {derived.latencyChart.hasAnyData ? (
                    <ModelLatencyLineChart
                      series={derived.latencyChart}
                      granularity={dataGranularity}
                      animationKey={animationKey}
                      visualKey={locale}
                      ttftLabel={m.insights.colTtft}
                      latencyLabel={m.insights.colLatency}
                      inProgressLabel={inProgressLabel}
                      ariaLabel={m.insights.modelDialogLatencyAria(displayModel)}
                      legendAriaLabel={m.insights.modelDialogLatencyLegendAria}
                    />
                  ) : (
                    <p className="insights-detail-chart-empty">{m.insights.modelDialogChartEmpty}</p>
                  )}
                </section>

                {/* 4. 成功率折线 */}
                <section className="insights-model-chart-card" aria-labelledby="model-detail-success-title">
                  <div className="insights-model-chart-head">
                    <div>
                      <h3 id="model-detail-success-title">{m.insights.modelDialogSuccessTitle}</h3>
                      <p className="insights-panel-sub">
                        {dataGranularity === 'week'
                          ? m.insights.modelDialogSuccessSubWeek
                          : m.insights.modelDialogSuccessSubDay}
                      </p>
                    </div>
                  </div>
                  <p className="sr-only">
                    {m.insights.modelDialogSuccessSummary(
                      displayModel,
                      kpiText('successRate'),
                      derived.successRateChart.hasAnyData,
                    )}
                  </p>
                  {derived.successRateChart.hasAnyData ? (
                    <ModelSuccessRateLineChart
                      series={derived.successRateChart}
                      granularity={dataGranularity}
                      animationKey={animationKey}
                      visualKey={locale}
                      metricLabel={m.insights.colSuccessRate}
                      inProgressLabel={inProgressLabel}
                      ariaLabel={m.insights.modelDialogSuccessAria(displayModel)}
                    />
                  ) : (
                    <p className="insights-detail-chart-empty">{m.insights.modelDialogChartEmpty}</p>
                  )}
                </section>
              </div>
            </>
          ) : (
            <div className="insights-dialog-placeholder" aria-hidden="true" />
          )}
        </div>
      </SpotlightCard>
    </dialog>
  )
}
