import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type RefObject } from 'react'
import type { Board, Entry, Period } from '../api/leaderboards'
import { BoardIcon } from '../components/BoardIcons'
import { LeaderboardView } from '../components/LeaderboardPanel'
import { useLeaderboard } from '../hooks/useLeaderboard'
import { formatLocalizedError, useI18n } from '../i18n'
import { BOARD_ORDER, PERIOD_ORDER } from '../leaderboardLabels'
import { AdminError, adminRequest, csrfRequest, jsonRequest, type AdminSession, type ModelsRefreshResult } from './api'
import { waitForExclusion } from './refreshLeaderboard'
import { Users } from './Users'
import { ConfirmDialog } from './ConfirmDialog'

const SYNC_FEEDBACK_MS = 4_000
const SYNC_MODELS_TIMEOUT_MS = 28_000

type ThumbRect = { x: number; y: number; w: number; h: number; ready: boolean; animate: boolean }

function usePressedThumb(containerRef: RefObject<HTMLElement | null>, activeKey: string) {
  const [rect, setRect] = useState<ThumbRect>({ x: 0, y: 0, w: 0, h: 0, ready: false, animate: false })
  const prevKeyRef = useRef<string | null>(null)
  const lastWidthRef = useRef<number>(0)
  useLayoutEffect(() => {
    const container = containerRef.current
    if (!container) return
    const keyChanged = prevKeyRef.current !== null && prevKeyRef.current !== activeKey
    prevKeyRef.current = activeKey
    const measure = (reason: 'effect' | 'observer' | 'window-resize') => {
      const target = container.querySelector<HTMLElement>('button[aria-pressed="true"]')
      if (!target || target.offsetWidth === 0 || target.offsetHeight === 0) {
        setRect((prev) => (prev.ready ? { ...prev, ready: false, animate: false } : prev))
        return
      }
      const containerWidth = container.clientWidth
      const widthChanged = lastWidthRef.current !== 0 && Math.abs(containerWidth - lastWidthRef.current) > 1
      lastWidthRef.current = containerWidth
      const x = target.offsetLeft
      const y = target.offsetTop
      const w = target.offsetWidth
      const h = target.offsetHeight
      setRect((prev) => {
        const shouldAnimate = !prev.ready || reason === 'window-resize' || widthChanged
          ? false
          : reason === 'effect'
            ? keyChanged
            : prev.animate
        return prev.x === x && prev.y === y && prev.w === w && prev.h === h && prev.ready && prev.animate === shouldAnimate
          ? prev
          : { x, y, w, h, ready: true, animate: shouldAnimate }
      })
    }
    measure('effect')
    const onObserver = () => measure('observer')
    const onResize = () => measure('window-resize')
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(onObserver) : null
    if (observer) {
      observer.observe(container)
      container.querySelectorAll<HTMLElement>('button').forEach((node) => observer.observe(node))
    }
    window.addEventListener('resize', onResize)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', onResize)
    }
  }, [containerRef, activeKey])
  return rect
}

function trackButtonSpotlight(event: PointerEvent<HTMLElement>) {
  const bounds = event.currentTarget.getBoundingClientRect()
  event.currentTarget.style.setProperty('--spot-x', `${(event.clientX - bounds.left).toFixed(1)}px`)
  event.currentTarget.style.setProperty('--spot-y', `${(event.clientY - bounds.top).toFixed(1)}px`)
  event.currentTarget.dataset.spotActive = 'true'
}

function clearButtonSpotlight(event: PointerEvent<HTMLElement>) {
  delete event.currentTarget.dataset.spotActive
}

export function Leaderboards({ session, onExpired, active = true }: { session: AdminSession; onExpired: () => void; active?: boolean }) {
  const { locale, m } = useI18n()
  const [selection, setSelection] = useState<{ board: Board; period: Period; version: number }>({ board: 'usage', period: 'today', version: 0 })
  const [hiddenView, setHiddenView] = useState(false)
  const [busy, setBusy] = useState('')
  const [target, setTarget] = useState<{ entry: Entry; generatedAt: string } | null>(null)
  const [syncingModels, setSyncingModels] = useState(false)
  const [syncFeedback, setSyncFeedback] = useState<{ updated: boolean; count: number } | null>(null)
  const [syncError, setSyncError] = useState<{ csrf?: string; error: unknown } | null>(null)
  const feedbackTimer = useRef<number | null>(null)
  const syncViewSeq = useRef(0)
  const viewControlRef = useRef<HTMLFieldSetElement>(null)
  const boardControlRef = useRef<HTMLFieldSetElement>(null)
  const periodControlRef = useRef<HTMLFieldSetElement>(null)
  const { board, period } = selection
  const result = useLeaderboard(board, period, selection.version, active && !hiddenView)
  const shown = result.data ?? selection
  const viewThumb = usePressedThumb(viewControlRef, `${hiddenView ? 'excluded' : 'active'}:${locale}:${active}`)
  const boardThumb = usePressedThumb(boardControlRef, `${shown.board}:${locale}:${active && !hiddenView}`)
  const periodThumb = usePressedThumb(periodControlRef, `${shown.period}:${locale}:${active && !hiddenView}`)
  const syncErrorMessage = syncError && syncError.csrf === session.csrf_token
    ? formatLocalizedError(syncError.error, (msg) => msg.admin.errors.network, locale)
    : ''
  function clearFeedbackTimer() {
    if (feedbackTimer.current !== null) {
      window.clearTimeout(feedbackTimer.current)
      feedbackTimer.current = null
    }
  }
  useEffect(() => () => clearFeedbackTimer(), [])
  useEffect(() => {
    if (!active || hiddenView) return
    return () => {
      syncViewSeq.current += 1
      clearFeedbackTimer()
      setTarget(null)
      setSyncError(null)
      setSyncFeedback(null)
      setSelection((old) => ({ ...old, version: old.version + 1 }))
    }
  }, [active, hiddenView])
  function select(change: Partial<{ board: Board; period: Period }>) {
    setSelection((current) => {
      const base = result.error && result.data ? result.data : current
      const next = { board: change.board ?? base.board, period: change.period ?? base.period }
      return !result.error && next.board === current.board && next.period === current.period ? current : { ...next, version: current.version + 1 }
    })
  }
  async function hide(entry: Entry, generatedAt: string) {
    if (busy) return
    setBusy(entry.client_id)
    try {
      await adminRequest(`users/${entry.client_id}/ranking-visibility`, jsonRequest('PUT', { hidden: true }, session.csrf_token))
      void waitForExclusion(board, period, generatedAt, entry.client_id).then(() => {
        setSelection((old) => ({ ...old, version: old.version + 1 })); setBusy('')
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
    <fieldset className="board-control admin-view-control" ref={viewControlRef} data-glider-ready={viewThumb.ready ? 'true' : undefined} data-active-view={hiddenView ? 'excluded' : 'active'}>
      <legend className="sr-only">{m.admin.viewLegend}</legend>
      <span
        className="admin-view-glider"
        aria-hidden="true"
        style={{
          transform: `translate3d(${viewThumb.x}px, ${viewThumb.y}px, 0)`,
          width: `${viewThumb.w}px`,
          height: `${viewThumb.h}px`,
          opacity: viewThumb.ready ? 1 : 0,
          transition: viewThumb.animate ? undefined : 'none',
        }}
      />
      <button type="button" data-view-tab="active" aria-pressed={!hiddenView} onClick={() => setHiddenView(false)}><span className="admin-view-dot" aria-hidden="true" />{m.admin.activeBoardTab}</button>
      <button type="button" data-view-tab="excluded" aria-pressed={hiddenView} onClick={() => setHiddenView(true)}><span className="admin-view-dot" aria-hidden="true" />{m.admin.excludedUsersTab}</button>
    </fieldset>
    <div className="tab-view admin-board-stage" data-board={shown.board} hidden={hiddenView}>
      <div className="ranking-toolbar admin-spotlight" onPointerMove={trackButtonSpotlight} onPointerLeave={clearButtonSpotlight}>
        <fieldset className="board-control admin-board-pills" ref={boardControlRef} data-glider-ready={boardThumb.ready ? 'true' : undefined}>
          <legend className="sr-only">{m.publicPage.boardLegend}</legend>
          <span
            className="admin-board-glider"
            aria-hidden="true"
            style={{
              transform: `translate3d(${boardThumb.x}px, ${boardThumb.y}px, 0)`,
              width: `${boardThumb.w}px`,
              height: `${boardThumb.h}px`,
              opacity: boardThumb.ready ? 1 : 0,
              transition: boardThumb.animate ? undefined : 'none',
            }}
          />
          {BOARD_ORDER.map((item) => <button key={item} type="button" data-board-option={item} aria-pressed={shown.board === item} onClick={() => select({ board: item })}><BoardIcon board={item} className="board-option-icon" />{m.boards[item].label}</button>)}
        </fieldset>
        <fieldset className="period-control admin-period-pills" ref={periodControlRef} data-glider-ready={periodThumb.ready ? 'true' : undefined}>
          <legend className="sr-only">{m.publicPage.periodLegend}</legend>
          <span
            className="admin-period-glider"
            aria-hidden="true"
            style={{
              transform: `translate3d(${periodThumb.x}px, ${periodThumb.y}px, 0)`,
              width: `${periodThumb.w}px`,
              height: `${periodThumb.h}px`,
              opacity: periodThumb.ready ? 1 : 0,
              transition: periodThumb.animate ? undefined : 'none',
            }}
          />
          {PERIOD_ORDER.map((item) => <button key={item} type="button" aria-pressed={shown.period === item} onClick={() => select({ period: item })}>{m.periods[item]}</button>)}
        </fieldset>
      </div>
      {syncErrorMessage && <p className="admin-error admin-sync-error" role="alert">{syncErrorMessage}</p>}
      <LeaderboardView quietSwitch board={board} period={period} result={result} headingAction={<>{session.models_refresh_enabled && <button className="admin-button admin-refresh" type="button" disabled={syncingModels} onClick={() => void syncModels()}>{syncLabel}</button>}<button className="admin-button admin-refresh" type="button" disabled={!!busy} onClick={() => setSelection((old) => ({ ...old, version: old.version + 1 }))}>{m.admin.refreshButton}</button></>} renderAction={(entry, generatedAt, stale) => <button className="admin-button admin-button--danger admin-button--moderation" type="button" disabled={!!busy || stale} onClick={() => setTarget({ entry, generatedAt })}>{busy === entry.client_id ? m.admin.excludingBusy : m.admin.excludeButton}</button>} />
    </div>
    <div className="tab-view" hidden={!hiddenView}><Users session={session} hiddenOnly active={active && hiddenView} onExpired={onExpired} /></div>
    {target && <ConfirmDialog title={m.admin.excludeConfirmTitle(target.entry.display_name)} detail={m.admin.excludeConfirmDetail} onCancel={() => setTarget(null)} onConfirm={() => hide(target.entry, target.generatedAt)} />}
  </section>
}
