import { useCallback, useEffect, useRef, useState } from 'react'
import { invalidateLeaderboardCache } from './api/leaderboardCache'
import { prefetchLeaderboard, type Board, type Period } from './api/leaderboards'
import { BOARD_METRIC_KINDS, BOARD_ORDER, PERIOD_ORDER } from './leaderboardLabels'
import { BoardIcon } from './components/BoardIcons'
import { SpotlightCard } from './components/KineticPrimitives'
import { LeaderboardView } from './components/LeaderboardPanel'
import { Avatar } from './components/LeaderboardTable'
import { SiteFooter } from './components/SiteFooter'
import { SiteHeader } from './components/SiteHeader'
import { formatMetric } from './formatMetrics'
import { clearSpotlight, primeSpotlight, updateSpotlightCoords, useSlidingIndicator } from './hooks/useKineticMotion'
import { useLeaderboard } from './hooks/useLeaderboard'
import { useI18n } from './i18n'
import './styles/app.css'

const HOVER_PREFETCH_DELAY_MS = 45
const IDLE_SIBLING_PREFETCH_DELAY_MS = 1_000

export default function App({ active = true }: { active?: boolean }) {
  const { locale, m } = useI18n()
  const [selection, setSelection] = useState<{ board: Board; period: Period; version: number }>({
    board: 'usage',
    period: 'today',
    version: 0,
  })
  const { board, period } = selection
  const result = useLeaderboard(board, period, selection.version, active)
  // 点击侧边 Tab 与周期按钮立即高亮并移动滑块（0ms 触觉反馈）；仅当请求失败时回退到当前仍展示的榜单状态。
  const activeSelection = result.error && result.data ? result.data : selection
  const dataBoard = result.data?.board ?? activeSelection.board

  const boardRef = useRef<HTMLFieldSetElement | null>(null)
  const boardThumbRef = useRef<HTMLSpanElement | null>(null)
  const periodRef = useRef<HTMLFieldSetElement | null>(null)
  const periodThumbRef = useRef<HTMLSpanElement | null>(null)
  const hoverPrefetchTimerRef = useRef<number | null>(null)

  useSlidingIndicator(boardRef, boardThumbRef, activeSelection.board, `${locale}:${active}`)
  useSlidingIndicator(periodRef, periodThumbRef, activeSelection.period, `${locale}:${active}`)

  const cancelHoverPrefetch = useCallback(() => {
    if (hoverPrefetchTimerRef.current !== null) {
      window.clearTimeout(hoverPrefetchTimerRef.current)
      hoverPrefetchTimerRef.current = null
    }
  }, [])

  const schedulePrefetch = useCallback((targetBoard: Board, targetPeriod: Period) => {
    cancelHoverPrefetch()
    if (!active) return
    hoverPrefetchTimerRef.current = window.setTimeout(() => {
      hoverPrefetchTimerRef.current = null
      prefetchLeaderboard(targetBoard, targetPeriod)
    }, HOVER_PREFETCH_DELAY_MS)
  }, [active, cancelHoverPrefetch])

  useEffect(() => cancelHoverPrefetch, [cancelHoverPrefetch])

  useEffect(() => {
    if (!active) return
    return () => {
      invalidateLeaderboardCache()
      setSelection((old) => ({ ...old, version: old.version + 1 }))
    }
  }, [active])

  // 当前周期首屏数据稳定后，利用空闲时间静默预热同周期其余 4 榜，实现 0ms 切榜与首帧直出五维雷达。
  const hasLoadedActivePeriod = Boolean(active && result.data && result.data.period === period && !result.loading)
  useEffect(() => {
    if (!hasLoadedActivePeriod) return
    let idleId: number | null = null
    const timer = window.setTimeout(() => {
      const warmSiblings = () => {
        for (const sibling of BOARD_ORDER) {
          if (sibling !== board) prefetchLeaderboard(sibling, period)
        }
      }
      if (typeof window.requestIdleCallback === 'function') {
        idleId = window.requestIdleCallback(warmSiblings, { timeout: 1_500 })
      } else {
        warmSiblings()
      }
    }, IDLE_SIBLING_PREFETCH_DELAY_MS)
    return () => {
      window.clearTimeout(timer)
      if (idleId !== null && typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(idleId)
      }
    }
  }, [hasLoadedActivePeriod, board, period])

  function select(change: Partial<{ board: Board; period: Period }>) {
    cancelHoverPrefetch()
    setSelection((current) => {
      const base = result.error && result.data ? result.data : current
      const next = { board: change.board ?? base.board, period: change.period ?? base.period }
      return !result.error && next.board === current.board && next.period === current.period
        ? current
        : { ...next, version: current.version + 1 }
    })
  }

  const activeBoardMeta = m.boards[dataBoard]
  const metricTag = !activeBoardMeta.unit || activeBoardMeta.metric.toLowerCase() === activeBoardMeta.unit.toLowerCase()
    ? activeBoardMeta.metric
    : `${activeBoardMeta.metric} · ${activeBoardMeta.unit}`
  const leader = result.data?.entries[0] ?? null

  return (
    <div className="app-shell" data-board={activeSelection.board}>
      <div className="aurora-canvas" data-board={activeSelection.board} aria-hidden="true">
        <span className="aurora-orb aurora-orb--1" />
        <span className="aurora-orb aurora-orb--2" />
        <span className="aurora-orb aurora-orb--3" />
        <span className="aurora-grid" />
      </div>

      <SiteHeader board={activeSelection.board} />

      <main id="main" className="page-width arena-main">
        <section id="overview" className="overview ranking-masthead" aria-labelledby="page-title">
          <div className="overview-lead">
            <div className="eyebrow-row">
              <span className="prism-dots" aria-hidden="true">
                {BOARD_ORDER.map((item) => (
                  <span
                    key={item}
                    className={`prism-dot prism-dot--${item}${activeSelection.board === item ? ' prism-dot--active' : ''}`}
                  />
                ))}
              </span>
              <p className="eyebrow">{m.publicPage.eyebrow}</p>
            </div>
            <h1 id="page-title">{m.publicPage.title}</h1>
          </div>

          <div className="ranking-masthead-controls">
            <fieldset ref={periodRef} className="period-control">
              <legend className="sr-only">{m.publicPage.periodLegend}</legend>
              <span ref={periodThumbRef} className="sliding-thumb period-sliding-thumb" aria-hidden="true" />
              {PERIOD_ORDER.map((item) => (
                <button
                  key={item}
                  type="button"
                  aria-pressed={activeSelection.period === item}
                  onPointerEnter={() => {
                    if (item !== activeSelection.period) schedulePrefetch(activeSelection.board, item)
                  }}
                  onPointerLeave={cancelHoverPrefetch}
                  onFocus={() => {
                    if (item !== activeSelection.period) schedulePrefetch(activeSelection.board, item)
                  }}
                  onBlur={cancelHoverPrefetch}
                  onClick={() => select({ period: item })}
                >
                  {m.periods[item]}
                </button>
              ))}
            </fieldset>
          </div>
        </section>

        <div className="arena-layout">
          <aside className="arena-rail" data-board={activeSelection.board}>
            <div className="ranking-toolbar arena-switchboard">
              <fieldset ref={boardRef} className="board-control">
                <legend className="sr-only">{m.publicPage.boardLegend}</legend>
                <span ref={boardThumbRef} className="sliding-thumb board-sliding-thumb" aria-hidden="true" />
                {BOARD_ORDER.map((item) => (
                  <button
                    key={item}
                    type="button"
                    data-board-option={item}
                    aria-pressed={activeSelection.board === item}
                    onPointerEnter={(event) => {
                      primeSpotlight(event)
                      if (item !== activeSelection.board) schedulePrefetch(item, activeSelection.period)
                    }}
                    onPointerMove={updateSpotlightCoords}
                    onPointerLeave={(event) => {
                      clearSpotlight(event)
                      cancelHoverPrefetch()
                    }}
                    onFocus={() => {
                      if (item !== activeSelection.board) schedulePrefetch(item, activeSelection.period)
                    }}
                    onBlur={cancelHoverPrefetch}
                    onClick={() => select({ board: item })}
                  >
                    <span className="board-icon-badge" aria-hidden="true">
                      <BoardIcon board={item} className="board-option-icon" />
                    </span>
                    {m.boards[item].label}
                    <span className="board-active-pip" aria-hidden="true" />
                  </button>
                ))}
              </fieldset>
            </div>

            <SpotlightCard className="rail-pulse-card" aria-hidden="true">
              <div className="rail-pulse-head">
                <span className="rail-pulse-title">
                  <span className="rail-pulse-dot" />
                  {m.publicPage.railPulseTitle}
                </span>
                <span className="rail-pulse-metric-pill">{metricTag}</span>
              </div>
              {leader && result.data ? (
                <div className="rail-pulse-leader">
                  <Avatar id={leader.avatar_id} url={leader.avatar_url} catalog={result.avatars} />
                  <div className="rail-pulse-leader-copy">
                    <span className="rail-pulse-leader-tag">{m.publicPage.railTopLeader}</span>
                    <strong className="rail-pulse-leader-name">{leader.display_name}</strong>
                  </div>
                  <span className="rail-pulse-leader-score">
                    {formatMetric(leader.metric, BOARD_METRIC_KINDS[dataBoard], locale)}
                  </span>
                </div>
              ) : (
                <div className="rail-pulse-empty">{m.publicPage.railAwaiting}</div>
              )}
              {result.data && (
                <div className="rail-pulse-foot">
                  <span>{m.publicPage.railContenders(result.data.entries.length)}</span>
                  <span>UTC {result.data.start}</span>
                </div>
              )}
            </SpotlightCard>
          </aside>

          <section id="ranking" className="ranking-section arena-stage" aria-label={m.publicPage.sectionAria}>
            <LeaderboardView board={board} period={period} result={result} quietSwitch arena={active} />
          </section>
        </div>
      </main>

      <SiteFooter board={activeSelection.board} />
    </div>
  )
}
