import { useEffect, useRef, useState } from 'react'
import type { Board, Period } from './api/leaderboards'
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

export default function App({ active = true }: { active?: boolean }) {
  const { locale, m } = useI18n()
  const [selection, setSelection] = useState<{ board: Board; period: Period; version: number }>({
    board: 'usage',
    period: 'today',
    version: 0,
  })
  const { board, period } = selection
  const result = useLeaderboard(board, period, selection.version, active)
  const shown = result.data ?? selection

  const boardRef = useRef<HTMLFieldSetElement | null>(null)
  const periodRef = useRef<HTMLFieldSetElement | null>(null)
  const boardThumbStyle = useSlidingIndicator(boardRef, `${shown.board}:${locale}`)
  const periodThumbStyle = useSlidingIndicator(periodRef, `${shown.period}:${locale}`)

  useEffect(() => {
    if (!active) return
    return () => setSelection((old) => ({ ...old, version: old.version + 1 }))
  }, [active])

  function select(change: Partial<{ board: Board; period: Period }>) {
    setSelection((current) => {
      const base = result.error && result.data ? result.data : current
      const next = { board: change.board ?? base.board, period: change.period ?? base.period }
      return !result.error && next.board === current.board && next.period === current.period
        ? current
        : { ...next, version: current.version + 1 }
    })
  }

  const activeBoardMeta = m.boards[shown.board]
  const metricTag = !activeBoardMeta.unit || activeBoardMeta.metric.toLowerCase() === activeBoardMeta.unit.toLowerCase()
    ? activeBoardMeta.metric
    : `${activeBoardMeta.metric} · ${activeBoardMeta.unit}`
  const leader = result.data?.entries[0] ?? null

  return (
    <div className="app-shell" data-board={shown.board}>
      <div className="aurora-canvas" aria-hidden="true">
        <span className="aurora-orb aurora-orb--1" />
        <span className="aurora-orb aurora-orb--2" />
        <span className="aurora-orb aurora-orb--3" />
        <span className="aurora-grid" />
      </div>

      <SiteHeader />

      <main id="main" className="page-width arena-main">
        <div className="arena-layout">
          <aside className="arena-rail">
            <section id="overview" className="overview" aria-labelledby="page-title">
              <div className="overview-lead">
                <div className="eyebrow-row">
                  <span className="prism-dots" aria-hidden="true">
                    {BOARD_ORDER.map((item) => (
                      <span
                        key={item}
                        className={`prism-dot prism-dot--${item}${shown.board === item ? ' prism-dot--active' : ''}`}
                      />
                    ))}
                  </span>
                  <p className="eyebrow">{m.publicPage.eyebrow}</p>
                </div>
                <h1 id="page-title">{m.publicPage.title}</h1>
              </div>
            </section>

            <div className="ranking-toolbar arena-switchboard">
              <fieldset ref={boardRef} className="board-control">
                <legend className="sr-only">{m.publicPage.boardLegend}</legend>
                <span className="sliding-thumb board-sliding-thumb" style={boardThumbStyle} aria-hidden="true" />
                {BOARD_ORDER.map((item) => (
                  <button
                    key={item}
                    type="button"
                    data-board-option={item}
                    aria-pressed={shown.board === item}
                    onPointerEnter={primeSpotlight}
                    onPointerMove={updateSpotlightCoords}
                    onPointerLeave={clearSpotlight}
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

              <fieldset ref={periodRef} className="period-control">
                <legend className="sr-only">{m.publicPage.periodLegend}</legend>
                <span className="sliding-thumb period-sliding-thumb" style={periodThumbStyle} aria-hidden="true" />
                {PERIOD_ORDER.map((item) => (
                  <button
                    key={item}
                    type="button"
                    aria-pressed={shown.period === item}
                    onClick={() => select({ period: item })}
                  >
                    {m.periods[item]}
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
                    {formatMetric(leader.metric, BOARD_METRIC_KINDS[shown.board], locale)}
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

      <SiteFooter />
    </div>
  )
}
