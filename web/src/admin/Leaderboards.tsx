import { useCallback, useEffect, useRef, useState } from 'react'
import { invalidateLeaderboardCache } from '../api/leaderboardCache'
import { prefetchLeaderboard, type Board, type Entry, type Period } from '../api/leaderboards'
import { BoardIcon } from '../components/BoardIcons'
import { LeaderboardView } from '../components/LeaderboardPanel'
import { clearSpotlight, primeSpotlight, trackSpotlight, useSlidingIndicator } from '../hooks/useKineticMotion'
import { useLeaderboard } from '../hooks/useLeaderboard'
import { formatLocalizedError, useI18n } from '../i18n'
import { BOARD_ORDER, PERIOD_ORDER } from '../leaderboardLabels'
import { AdminError, adminRequest, csrfRequest, jsonRequest, type AdminSession, type ModelsRefreshResult } from './api'
import { waitForExclusion } from './refreshLeaderboard'
import { Users } from './Users'
import { ConfirmDialog } from './ConfirmDialog'

const SYNC_FEEDBACK_MS = 4_000
const SYNC_MODELS_TIMEOUT_MS = 28_000
const HOVER_PREFETCH_DELAY_MS = 45

export function Leaderboards({
  session,
  onExpired,
  active = true,
  onBoardChange,
}: {
  session: AdminSession
  onExpired: () => void
  active?: boolean
  onBoardChange?: (board: Board) => void
}) {
  const { locale, m } = useI18n()
  const [selection, setSelection] = useState<{
    board: Board
    period: Period
    page: number
    limit: number
    q: string
    version: number
  }>({ board: 'usage', period: 'today', page: 1, limit: 100, q: '', version: 0 })
  const [hiddenView, setHiddenView] = useState(false)
  const [busy, setBusy] = useState('')
  const [target, setTarget] = useState<{ entry: Entry; generatedAt: string } | null>(null)
  const [syncingModels, setSyncingModels] = useState(false)
  const [syncFeedback, setSyncFeedback] = useState<{ updated: boolean; count: number } | null>(null)
  const [syncError, setSyncError] = useState<{ csrf?: string; error: unknown } | null>(null)
  const feedbackTimer = useRef<number | null>(null)
  const hoverPrefetchTimerRef = useRef<number | null>(null)
  const mountedRef = useRef(true)
  const syncViewSeq = useRef(0)
  const viewControlRef = useRef<HTMLFieldSetElement>(null)
  const viewThumbRef = useRef<HTMLSpanElement>(null)
  const boardControlRef = useRef<HTMLFieldSetElement>(null)
  const boardThumbRef = useRef<HTMLSpanElement>(null)
  const periodControlRef = useRef<HTMLFieldSetElement>(null)
  const periodThumbRef = useRef<HTMLSpanElement>(null)
  const { board, period, page, limit, q } = selection
  const result = useLeaderboard(board, period, selection.version, active && !hiddenView, { page, limit, q })
  // 点击榜别/周期按钮立即高亮并移动滑块；若加载失败则回退到当前仍展示的榜单状态，下榜按钮仍在加载期间保持禁用。
  const activeSelection = result.error && result.data ? result.data : selection

  const cancelHoverPrefetch = useCallback(() => {
    if (hoverPrefetchTimerRef.current !== null) {
      window.clearTimeout(hoverPrefetchTimerRef.current)
      hoverPrefetchTimerRef.current = null
    }
  }, [])

  const schedulePrefetch = useCallback((targetBoard: Board, targetPeriod: Period) => {
    cancelHoverPrefetch()
    if (!active || hiddenView) return
    hoverPrefetchTimerRef.current = window.setTimeout(() => {
      hoverPrefetchTimerRef.current = null
      prefetchLeaderboard(targetBoard, targetPeriod, { page: 1, limit, q: '' })
    }, HOVER_PREFETCH_DELAY_MS)
  }, [active, hiddenView, cancelHoverPrefetch, limit])

  const prefetchPage = useCallback((targetPage: number) => {
    if (!active || hiddenView || targetPage < 1) return
    prefetchLeaderboard(activeSelection.board, activeSelection.period, { page: targetPage, limit, q })
  }, [active, hiddenView, activeSelection.board, activeSelection.period, limit, q])

  useEffect(() => {
    if (active) onBoardChange?.(activeSelection.board)
  }, [active, onBoardChange, activeSelection.board])

  useSlidingIndicator(viewControlRef, viewThumbRef, hiddenView ? 'excluded' : 'active', `${locale}:${active}`)
  useSlidingIndicator(boardControlRef, boardThumbRef, activeSelection.board, `${locale}:${active && !hiddenView}`)
  useSlidingIndicator(periodControlRef, periodThumbRef, activeSelection.period, `${locale}:${active && !hiddenView}`)

  const syncErrorMessage = syncError && syncError.csrf === session.csrf_token
    ? formatLocalizedError(syncError.error, (msg) => msg.admin.errors.network, locale)
    : ''
  function clearFeedbackTimer() {
    if (feedbackTimer.current !== null) {
      window.clearTimeout(feedbackTimer.current)
      feedbackTimer.current = null
    }
  }
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearFeedbackTimer()
      cancelHoverPrefetch()
    }
  }, [cancelHoverPrefetch])
  useEffect(() => {
    if (!active || hiddenView) return
    return () => {
      syncViewSeq.current += 1
      clearFeedbackTimer()
      cancelHoverPrefetch()
      invalidateLeaderboardCache()
      setTarget(null)
      setSyncError(null)
      setSyncFeedback(null)
      setSelection((old) => ({ ...old, version: old.version + 1 }))
    }
  }, [active, hiddenView, cancelHoverPrefetch])
  function select(change: Partial<{ board: Board; period: Period }>) {
    cancelHoverPrefetch()
    setSelection((current) => {
      const base = result.error && result.data ? result.data : current
      const nextBoard = change.board ?? base.board
      const nextPeriod = change.period ?? base.period
      if (!result.error && nextBoard === current.board && nextPeriod === current.period && current.page === 1 && current.q === '') {
        return current
      }
      return { ...current, board: nextBoard, period: nextPeriod, page: 1, q: '', version: current.version + 1 }
    })
  }
  const fallbackBoard = result.error && result.data ? result.data.board : null
  const fallbackPeriod = result.error && result.data ? result.data.period : null

  // 管理端在末页下榜唯一条目或周期刷新后人数减少时，在提交 DOM 前自动回退到有效末页。
  if (
    active
    && !hiddenView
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
  function forceRefresh() {
    cancelHoverPrefetch()
    invalidateLeaderboardCache()
    setSelection((old) => ({ ...old, version: old.version + 1 }))
  }
  async function hide(entry: Entry, generatedAt: string) {
    if (busy) return
    setBusy(entry.client_id)
    try {
      await adminRequest(`users/${entry.client_id}/ranking-visibility`, jsonRequest('PUT', { hidden: true }, session.csrf_token))
      invalidateLeaderboardCache()
      void waitForExclusion(board, period, generatedAt, entry.client_id, { page, limit, q }).then(() => {
        invalidateLeaderboardCache()
        if (!mountedRef.current) return
        setSelection((old) => ({ ...old, version: old.version + 1 }))
        setBusy('')
      })
    } catch (error) { setBusy(''); if (error instanceof AdminError && error.status === 401) onExpired(); throw error }
  }
  async function syncModels() {
    if (syncingModels) return
    const csrf = session.csrf_token
    const seq = syncViewSeq.current
    clearFeedbackTimer()
    setSyncingModels(true)
    setSyncFeedback(null)
    setSyncError(null)
    try {
      const res = await adminRequest<ModelsRefreshResult>('models/refresh', csrfRequest('POST', csrf), SYNC_MODELS_TIMEOUT_MS)
      if (syncViewSeq.current === seq) {
        setSyncFeedback({ updated: res.updated, count: res.model_count })
        feedbackTimer.current = window.setTimeout(() => {
          feedbackTimer.current = null
          setSyncFeedback(null)
        }, SYNC_FEEDBACK_MS)
      }
    } catch (error) {
      if (error instanceof AdminError && error.status === 401) onExpired()
      if (syncViewSeq.current === seq) {
        setSyncError({ csrf, error: error ?? true })
      }
    } finally {
      setSyncingModels(false)
    }
  }
  const syncLabel = syncingModels
    ? m.admin.syncingModelsBusy
    : syncFeedback
      ? (syncFeedback.updated ? m.admin.modelsUpdatedStatus(syncFeedback.count) : m.admin.modelsUpToDateStatus(syncFeedback.count))
      : m.admin.syncModelsButton
  return <section className="admin-section admin-section--boards" aria-label={m.admin.boardsRegion}>
    <div className="admin-heading"><div><p className="eyebrow admin-eyebrow admin-eyebrow--coral">{m.admin.boardsEyebrow}</p><h1>{m.admin.boardsTitle}</h1></div></div>
    <fieldset className="board-control admin-view-control" ref={viewControlRef} data-active-view={hiddenView ? 'excluded' : 'active'}>
      <legend className="sr-only">{m.admin.viewLegend}</legend>
      <span
        ref={viewThumbRef}
        className="admin-view-glider"
        aria-hidden="true"
      />
      <button type="button" data-view-tab="active" aria-pressed={!hiddenView} onClick={() => setHiddenView(false)}><span className="admin-view-dot" aria-hidden="true" />{m.admin.activeBoardTab}</button>
      <button type="button" data-view-tab="excluded" aria-pressed={hiddenView} onClick={() => setHiddenView(true)}><span className="admin-view-dot" aria-hidden="true" />{m.admin.excludedUsersTab}</button>
    </fieldset>
    <div className="tab-view admin-board-stage" data-board={activeSelection.board} hidden={hiddenView}>
      <div className="ranking-toolbar admin-spotlight" onPointerEnter={primeSpotlight} onPointerMove={trackSpotlight} onPointerLeave={clearSpotlight}>
        <fieldset className="board-control admin-board-pills" ref={boardControlRef}>
          <legend className="sr-only">{m.publicPage.boardLegend}</legend>
          <span
            ref={boardThumbRef}
            className="admin-board-glider"
            aria-hidden="true"
          />
          {BOARD_ORDER.map((item) => (
            <button
              key={item}
              type="button"
              data-board-option={item}
              aria-pressed={activeSelection.board === item}
              onPointerEnter={() => { if (item !== activeSelection.board) schedulePrefetch(item, activeSelection.period) }}
              onPointerLeave={cancelHoverPrefetch}
              onClick={() => select({ board: item })}
            >
              <BoardIcon board={item} className="board-option-icon" />
              {m.boards[item].label}
            </button>
          ))}
        </fieldset>
        <fieldset className="period-control admin-period-pills" ref={periodControlRef}>
          <legend className="sr-only">{m.publicPage.periodLegend}</legend>
          <span
            ref={periodThumbRef}
            className="admin-period-glider"
            aria-hidden="true"
          />
          {PERIOD_ORDER.map((item) => (
            <button
              key={item}
              type="button"
              aria-pressed={activeSelection.period === item}
              onPointerEnter={() => { if (item !== activeSelection.period) schedulePrefetch(activeSelection.board, item) }}
              onPointerLeave={cancelHoverPrefetch}
              onClick={() => select({ period: item })}
            >
              {m.periods[item]}
            </button>
          ))}
        </fieldset>
      </div>
      {syncErrorMessage && <p className="admin-error admin-sync-error" role="alert">{syncErrorMessage}</p>}
      <LeaderboardView
        quietSwitch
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
        headingAction={<>{session.models_refresh_enabled && <button className="admin-button admin-refresh" type="button" disabled={syncingModels} onClick={() => void syncModels()}>{syncLabel}</button>}<button className="admin-button admin-refresh" type="button" disabled={!!busy} onClick={forceRefresh}>{m.admin.refreshButton}</button></>}
        renderAction={(entry, generatedAt, stale) => <button className="admin-button admin-button--danger admin-button--moderation" type="button" disabled={!!busy || stale} onClick={() => setTarget({ entry, generatedAt })}>{busy === entry.client_id ? m.admin.excludingBusy : m.admin.excludeButton}</button>}
      />
    </div>
    <div className="tab-view" hidden={!hiddenView}><Users session={session} hiddenOnly active={active && hiddenView} onExpired={onExpired} /></div>
    {target && <ConfirmDialog title={m.admin.excludeConfirmTitle(target.entry.display_name)} detail={m.admin.excludeConfirmDetail} tone="danger" onCancel={() => setTarget(null)} onConfirm={() => hide(target.entry, target.generatedAt)} />}
  </section>
}
