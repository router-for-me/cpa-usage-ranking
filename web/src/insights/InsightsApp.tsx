import { useCallback, useEffect, useRef, useState } from 'react'
import { SiteFooter } from '../components/SiteFooter'
import { SiteHeader } from '../components/SiteHeader'
import { useSlidingIndicator } from '../hooks/useKineticMotion'
import { useI18n } from '../i18n'
import { BOARD_ORDER } from '../leaderboardLabels'
import {
  prefetchInsightsModels,
  type InsightsGranularity,
  type InsightsRankBy,
} from './api'
import type { ScaleMode, ValueMode } from './derive'
import { KpiSection } from './sections/KpiSection'
import { ModelDetailDialog } from './sections/ModelDetailDialog'
import { ModelRankingSection } from './sections/ModelRankingSection'
import { PeriodShareSection } from './sections/PeriodShareSection'
import { TokenCompositionSection } from './sections/TokenCompositionSection'
import { TopModelsSection } from './sections/TopModelsSection'
import { useInsightsModels, useInsightsOverview } from './useInsightsData'
import '../styles/app.css'
import './insights.css'

const GRANULARITY_ORDER: readonly InsightsGranularity[] = ['day', 'week']
const HOVER_PREFETCH_DELAY_MS = 45
const IDLE_PREFETCH_DELAY_MS = 1_000

export interface InsightsAppProps {
  active?: boolean
  /** 为 PR5 模型详情弹窗预留的模型选中回调。 */
  onSelectModel?: (model: string) => void
}

export default function InsightsApp({ active = true, onSelectModel }: InsightsAppProps) {
  const { locale, m } = useI18n()
  const [selection, setSelection] = useState<{
    granularity: InsightsGranularity
    rankBy: InsightsRankBy
    version: number
  }>({
    granularity: 'day',
    rankBy: 'tokens',
    version: 0,
  })
  const [valueMode, setValueMode] = useState<ValueMode>('value')
  const [scaleMode, setScaleMode] = useState<ScaleMode>('linear')
  const [selectedModel, setSelectedModel] = useState<string | null>(null)
  const [prevActive, setPrevActive] = useState(active)
  if (prevActive !== active) {
    setPrevActive(active)
    if (!active && selectedModel !== null) {
      setSelectedModel(null)
    }
  }

  const overviewResult = useInsightsOverview(active)
  const modelsResult = useInsightsModels(
    selection.granularity,
    selection.rankBy,
    selection.version,
    active,
  )

  // 点击立即高亮并移动滑块；仅在请求失败且有既有快照时回退到当前展示的参数。
  const activeSelection = modelsResult.error && modelsResult.data
    ? { granularity: modelsResult.data.granularity, rankBy: modelsResult.data.rank_by }
    : { granularity: selection.granularity, rankBy: selection.rankBy }

  const granularityRef = useRef<HTMLFieldSetElement | null>(null)
  const granularityThumbRef = useRef<HTMLSpanElement | null>(null)
  const hoverPrefetchTimerRef = useRef<number | null>(null)
  const pendingPrefetchesRef = useRef<Map<string, () => void>>(new Map())

  useSlidingIndicator(granularityRef, granularityThumbRef, activeSelection.granularity, locale)

  const cancelHoverPrefetch = useCallback(() => {
    if (hoverPrefetchTimerRef.current !== null) {
      window.clearTimeout(hoverPrefetchTimerRef.current)
      hoverPrefetchTimerRef.current = null
    }
  }, [])

  const cancelPendingPrefetches = useCallback(() => {
    for (const cancel of pendingPrefetchesRef.current.values()) {
      cancel()
    }
    pendingPrefetchesRef.current.clear()
  }, [])

  const runModelsPrefetch = useCallback(
    (targetGranularity: InsightsGranularity, targetRankBy: InsightsRankBy) => {
      const cancel = prefetchInsightsModels(targetGranularity, targetRankBy)
      if (cancel) {
        pendingPrefetchesRef.current.set(`${targetGranularity}:${targetRankBy}`, cancel)
      }
    },
    [],
  )

  const scheduleGranularityPrefetch = useCallback(
    (targetGranularity: InsightsGranularity, rankBy: InsightsRankBy) => {
      cancelHoverPrefetch()
      if (!active) return
      hoverPrefetchTimerRef.current = window.setTimeout(() => {
        hoverPrefetchTimerRef.current = null
        runModelsPrefetch(targetGranularity, rankBy)
      }, HOVER_PREFETCH_DELAY_MS)
    },
    [active, cancelHoverPrefetch, runModelsPrefetch],
  )

  // 离开 Insights（active 变为 false）或卸载时，清除悬停定时器并取消本页发起且无人等待的预取请求。
  useEffect(() => {
    if (!active) {
      cancelHoverPrefetch()
      cancelPendingPrefetches()
      return
    }
    return () => {
      cancelHoverPrefetch()
      cancelPendingPrefetches()
    }
  }, [active, cancelHoverPrefetch, cancelPendingPrefetches])

  // 当前粒度数据稳定后，利用空闲时间预取另一档 granularity，实现 30 天 / 全部瞬切。
  const modelsSettled = Boolean(
    active
    && modelsResult.data
    && !modelsResult.loading
    && modelsResult.data.granularity === selection.granularity
    && modelsResult.data.rank_by === selection.rankBy,
  )
  useEffect(() => {
    if (!modelsSettled) return
    const sibling: InsightsGranularity = selection.granularity === 'day' ? 'week' : 'day'
    let idleId: number | null = null
    const timer = window.setTimeout(() => {
      const warmSibling = () => {
        runModelsPrefetch(sibling, selection.rankBy)
      }
      if (typeof window.requestIdleCallback === 'function') {
        idleId = window.requestIdleCallback(warmSibling, { timeout: 1_500 })
      } else {
        warmSibling()
      }
    }, IDLE_PREFETCH_DELAY_MS)
    return () => {
      window.clearTimeout(timer)
      if (idleId !== null && typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(idleId)
      }
    }
  }, [modelsSettled, runModelsPrefetch, selection.granularity, selection.rankBy])

  const selectQuery = useCallback(
    (change: Partial<{ granularity: InsightsGranularity; rankBy: InsightsRankBy }>) => {
      cancelHoverPrefetch()
      setSelection((current) => {
        const base = modelsResult.error && modelsResult.data
          ? { granularity: modelsResult.data.granularity, rankBy: modelsResult.data.rank_by }
          : current
        const next = {
          granularity: change.granularity ?? base.granularity,
          rankBy: change.rankBy ?? base.rankBy,
        }
        return !modelsResult.error
          && next.granularity === current.granularity
          && next.rankBy === current.rankBy
          ? current
          : { ...next, version: current.version + 1 }
      })
    },
    [cancelHoverPrefetch, modelsResult.data, modelsResult.error],
  )

  const handleRankByChange = useCallback(
    (rankBy: InsightsRankBy) => selectQuery({ rankBy }),
    [selectQuery],
  )

  const handleGranularityChange = useCallback(
    (granularity: InsightsGranularity) => selectQuery({ granularity }),
    [selectQuery],
  )

  const handleSelectModel = useCallback(
    (model: string) => {
      setSelectedModel(model)
      onSelectModel?.(model)
    },
    [onSelectModel],
  )

  const handleCloseModelDialog = useCallback(() => {
    setSelectedModel(null)
  }, [])

  const latestGeneratedAt = modelsResult.data?.generated_at ?? overviewResult.data?.generated_at ?? null
  const updatedTime = latestGeneratedAt ? latestGeneratedAt.slice(0, 19).replace('T', ' ') : null
  const isSwitching = Boolean(
    modelsResult.loading
    && modelsResult.data
    && (
      modelsResult.data.granularity !== selection.granularity
      || modelsResult.data.rank_by !== selection.rankBy
    ),
  )

  const granularityLabels: Record<InsightsGranularity, string> = {
    day: m.insights.range30d,
    week: m.insights.rangeAll,
  }

  return (
    <div className="app-shell insights-shell" data-active={active ? 'true' : 'false'}>
      <div className="aurora-canvas" aria-hidden="true">
        <span className="aurora-orb aurora-orb--1" />
        <span className="aurora-orb aurora-orb--2" />
        <span className="aurora-orb aurora-orb--3" />
        <span className="aurora-grid" />
      </div>

      <SiteHeader current="insights" />

      <main
        id="insights-main"
        className="page-width insights-main"
        aria-busy={overviewResult.loading || modelsResult.loading}
        data-switching={isSwitching ? 'true' : undefined}
      >
        <section className="insights-masthead" aria-labelledby="insights-title">
          <div className="insights-masthead-lead">
            <div className="eyebrow-row">
              <span className="prism-dots" aria-hidden="true">
                {BOARD_ORDER.map((item) => (
                  <span key={item} className={`prism-dot prism-dot--${item}`} />
                ))}
              </span>
              <p className="eyebrow">{m.insights.eyebrow}</p>
            </div>
            <h1 id="insights-title">{m.insights.title}</h1>
          </div>

          <div className="insights-masthead-controls">
            <fieldset ref={granularityRef} className="insights-segmented insights-granularity-control">
              <legend className="sr-only">{m.insights.granularityLegend}</legend>
              <span ref={granularityThumbRef} className="sliding-thumb insights-seg-thumb" aria-hidden="true" />
              {GRANULARITY_ORDER.map((item) => (
                <button
                  key={item}
                  type="button"
                  aria-pressed={activeSelection.granularity === item}
                  onPointerEnter={() => {
                    if (item !== activeSelection.granularity) {
                      scheduleGranularityPrefetch(item, activeSelection.rankBy)
                    }
                  }}
                  onPointerLeave={cancelHoverPrefetch}
                  onFocus={() => {
                    if (item !== activeSelection.granularity) {
                      scheduleGranularityPrefetch(item, activeSelection.rankBy)
                    }
                  }}
                  onBlur={cancelHoverPrefetch}
                  onClick={() => selectQuery({ granularity: item })}
                >
                  {granularityLabels[item]}
                </button>
              ))}
            </fieldset>

            {updatedTime && (
              <span className="insights-updated-chip">{m.insights.updatedAt(updatedTime)}</span>
            )}
          </div>
        </section>

        <KpiSection
          overview={overviewResult.data}
          loading={overviewResult.loading}
          error={overviewResult.error}
          onRetry={overviewResult.retry}
        />

        <div className="insights-charts-grid">
          <TopModelsSection
            models={modelsResult.data}
            granularity={activeSelection.granularity}
            rankBy={activeSelection.rankBy}
            valueMode={valueMode}
            scaleMode={scaleMode}
            loading={modelsResult.loading}
            error={modelsResult.error}
            onRankByChange={handleRankByChange}
            onValueModeChange={setValueMode}
            onScaleModeChange={setScaleMode}
            onRetry={modelsResult.retry}
          />

          <PeriodShareSection
            models={modelsResult.data}
            rankBy={activeSelection.rankBy}
            loading={modelsResult.loading}
            error={modelsResult.error}
            onRetry={modelsResult.retry}
          />
        </div>

        <ModelRankingSection
          models={modelsResult.data}
          loading={modelsResult.loading}
          error={modelsResult.error}
          onRetry={modelsResult.retry}
          onSelectModel={handleSelectModel}
        />

        <TokenCompositionSection
          models={modelsResult.data}
          granularity={activeSelection.granularity}
          loading={modelsResult.loading}
          error={modelsResult.error}
          onRetry={modelsResult.retry}
        />
      </main>

      {active && selectedModel !== null && (
        <ModelDetailDialog
          model={selectedModel}
          granularity={activeSelection.granularity}
          active={active}
          onGranularityChange={handleGranularityChange}
          onClose={handleCloseModelDialog}
        />
      )}

      <SiteFooter />
    </div>
  )
}
