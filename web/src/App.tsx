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
const DEFAULT_BOARD: Board = 'usage'
const DEFAULT_PERIOD: Period = 'today'
const DEFAULT_LIMIT = 100

type SelectionState = {
  board: Board
  period: Period
  page: number
  limit: number
  q: string
  version: number
}

function readInitialSelection(): SelectionState {
  if (typeof window === 'undefined' || window.location.pathname !== '/') {
    return { board: DEFAULT_BOARD, period: DEFAULT_PERIOD, page: 1, limit: DEFAULT_LIMIT, q: '', version: 0 }
  }
  const params = new URLSearchParams(window.location.search)
  const rawBoard = params.get('board')
  const board: Board = BOARD_ORDER.includes(rawBoard as Board) ? (rawBoard as Board) : DEFAULT_BOARD
  const rawPeriod = params.get('period')
  const period: Period = PERIOD_ORDER.includes(rawPeriod as Period) ? (rawPeriod as Period) : DEFAULT_PERIOD
  const rawPage = Number.parseInt(params.get('page') ?? '', 10)
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? rawPage : 1
  const rawLimit = Number.parseInt(params.get('limit') ?? '', 10)
  const limit = rawLimit === 50 || rawLimit === 100 ? rawLimit : DEFAULT_LIMIT
  const q = (params.get('q') ?? '').trim().slice(0, 100)
  return { board, period, page, limit, q, version: 0 }
}

export default function App({ active = true }: { active?: boolean }) {
  const { locale, m } = useI18n()
  const [selection, setSelection] = useState<SelectionState>(readInitialSelection)
  const { board, period, page, limit, q } = selection
  const result = useLeaderboard(board, period, selection.version, active, { page, limit, q })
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

  // 公开页在根路径 `/` 上静默同步非默认榜单/周期/页码/搜索到 URL 查询参数，保持默认首页 URL 干净且支持分享直达。
  useEffect(() => {
    if (!active || typeof window === 'undefined' || window.location.pathname !== '/') return
    const params = new URLSearchParams()
    if (board !== DEFAULT_BOARD) params.set('board', board)
    if (period !== DEFAULT_PERIOD) params.set('period', period)
    if (page > 1) params.set('page', String(page))
    if (limit !== DEFAULT_LIMIT) params.set('limit', String(limit))
    if (q !== '') params.set('q', q)
    const nextSearch = params.toString()
    const target = nextSearch ? `/?${nextSearch}${window.location.hash}` : `/${window.location.hash}`
    const current = `${window.location.pathname}${window.location.search}${window.location.hash}`
    if (current !== target) {
      window.history.replaceState({}, '', target)
    }
  }, [active, board, period, page, limit, q])

  const cancelHoverPrefetch = useCallback(() => {
    if (hoverPrefetchTimerRef.current !== null) {
      window.clearTimeout(hoverPrefetchTimerRef.current)
      hoverPrefetchTimerRef.current = null
    }
  }, [])

  const schedulePrefetch = useCallback((targetBoard: Board, targetPeriod: Period, targetLimit = limit) => {
    cancelHoverPrefetch()
    if (!active) return
    hoverPrefetchTimerRef.current = window.setTimeout(() => {
      hoverPrefetchTimerRef.current = null
      prefetchLeaderboard(targetBoard, targetPeriod, { page: 1, limit: targetLimit, q: '' })
    }, HOVER_PREFETCH_DELAY_MS)
  }, [active, cancelHoverPrefetch, limit])

  const prefetchPage = useCallback((targetPage: number) => {
    if (!active || targetPage < 1) return
    prefetchLeaderboard(activeSelection.board, activeSelection.period, { page: targetPage, limit, q })
  }, [active, activeSelection.board, activeSelection.period, limit, q])

  useEffect(() => cancelHoverPrefetch, [cancelHoverPrefetch])

  useEffect(() => {
    if (!active) return
    return () => {
      invalidateLeaderboardCache()
      setSelection((old) => ({ ...old, version: old.version + 1 }))
    }
  }, [active])

  function select(change: Partial<{ board: Board; period: Period }>) {
    cancelHoverPrefetch()
    setSelection((current) => {
      const base = result.error && result.data ? result.data : current
      const nextBoard = change.board ?? base.board
      const nextPeriod = change.period ?? base.period
      if (!result.error && nextBoard === current.board && nextPeriod === current.period && current.page === 1 && current.q === '') {
        return current
      }
      return {
        ...current,
        board: nextBoard,
        period: nextPeriod,
        page: 1,
        q: '',
        version: current.version + 1,
      }
    })
  }

  const fallbackBoard = result.error && result.data ? result.data.board : null
  const fallbackPeriod = result.error && result.data ? result.data.period : null

  // 当已加载页因数据缩减变为空页（如 URL 指定越界页码或周期刷新后总人数减少）时，在提交 DOM 前回退到有效末页。
  if (
    active
    && !result.loading
    && !result.error
    && result.data
    && result.data.board === board
    && result.data.period === period
    && (result.data.query ?? '').toLowerCase() === q.toLowerCase()
    && result.data.offset === (page - 1) * limit
    && page > 1
    && result.data.entries.length === 0
    && result.data.total > 0
  ) {
    const lastValidPage = Math.max(1, Math.ceil(result.data.total / limit))
    if (lastValidPage < page) {
      setSelection((current) => (current.page > lastValidPage ? { ...current, page: lastValidPage } : current))
    }
  }

  const handlePageChange = useCallback((nextPage: number) => {
    cancelHoverPrefetch()
    setSelection((current) => {
      const targetBoard = fallbackBoard ?? current.board
      const targetPeriod = fallbackPeriod ?? current.period
      const rebased = targetBoard !== current.board || targetPeriod !== current.period
      if (!rebased && current.page === nextPage) return current
      return {
        ...current,
        board: targetBoard,
        period: targetPeriod,
        page: nextPage,
        version: rebased ? current.version + 1 : current.version,
      }
    })
  }, [cancelHoverPrefetch, fallbackBoard, fallbackPeriod])

  const handleLimitChange = useCallback((nextLimit: number) => {
    cancelHoverPrefetch()
    setSelection((current) => {
      const targetBoard = fallbackBoard ?? current.board
      const targetPeriod = fallbackPeriod ?? current.period
      const rebased = targetBoard !== current.board || targetPeriod !== current.period
      if (!rebased && current.limit === nextLimit && current.page === 1) return current
      return {
        ...current,
        board: targetBoard,
        period: targetPeriod,
        limit: nextLimit,
        page: 1,
        version: rebased ? current.version + 1 : current.version,
      }
    })
  }, [cancelHoverPrefetch, fallbackBoard, fallbackPeriod])

  const handleSearchChange = useCallback((nextQuery: string) => {
    cancelHoverPrefetch()
    setSelection((current) => {
      const targetBoard = fallbackBoard ?? current.board
      const targetPeriod = fallbackPeriod ?? current.period
      const rebased = targetBoard !== current.board || targetPeriod !== current.period
      if (!rebased && current.q === nextQuery && current.page === 1) return current
      return {
        ...current,
        board: targetBoard,
        period: targetPeriod,
        q: nextQuery,
        page: 1,
        version: rebased ? current.version + 1 : current.version,
      }
    })
  }, [cancelHoverPrefetch, fallbackBoard, fallbackPeriod])

  const activeBoardMeta = m.boards[dataBoard]
  const metricTag = !activeBoardMeta.unit || activeBoardMeta.metric.toLowerCase() === activeBoardMeta.unit.toLowerCase()
    ? activeBoardMeta.metric
    : `${activeBoardMeta.metric} · ${activeBoardMeta.unit}`
  const leader = result.data?.top_entries[0] ?? result.data?.entries[0] ?? null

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
                  <span>{m.publicPage.railContenders(result.data.total_participants)}</span>
                  <span>UTC {result.data.start}</span>
                </div>
              )}
            </SpotlightCard>
          </aside>

          <section id="ranking" className="ranking-section arena-stage" aria-label={m.publicPage.sectionAria}>
            <LeaderboardView
              board={board}
              period={period}
              page={page}
              limit={limit}
              searchQuery={q}
              onPageChange={handlePageChange}
              onLimitChange={handleLimitChange}
              onSearchChange={handleSearchChange}
              onPrefetchPage={prefetchPage}
              result={result}
              quietSwitch
              arena={active}
            />
          </section>
        </div>
      </main>

      <SiteFooter board={activeSelection.board} />
    </div>
  )
}
