import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { BentoGridIcon, BoardIcon, CloseIcon, SearchIcon, StreamViewIcon } from './BoardIcons'
import { BrandMark } from './Brand'
import { LeaderboardBentoGrid, LeaderboardTable } from './LeaderboardTable'
import { PodiumBento } from './PodiumBento'
import { TelemetryInspector } from './TelemetryInspector'
import { UpdatedTime } from './UpdatedTime'
import { useSlidingIndicator } from '../hooks/useKineticMotion'
import { useLeaderboard } from '../hooks/useLeaderboard'
import type { Board, Entry, Period } from '../api/leaderboards'
import { useI18n } from '../i18n'

type ViewMode = 'stream' | 'bento'

type PanelProps = {
  board: Board
  period: Period
  selectionVersion?: number
  renderAction?: (entry: Entry, generatedAt: string, stale: boolean) => ReactNode
  compactLoading?: boolean
  headingAction?: ReactNode
  arena?: boolean
}

export function LeaderboardPanel(props: PanelProps) {
  const result = useLeaderboard(props.board, props.period, props.selectionVersion ?? 0)
  return <LeaderboardView {...props} result={result} />
}

export function LeaderboardView({
  board,
  period,
  renderAction,
  compactLoading = false,
  headingAction,
  arena = false,
  quietSwitch = false,
  result: { data, loading, error, avatars, retry },
}: PanelProps & { quietSwitch?: boolean; result: ReturnType<typeof useLeaderboard> }) {
  const { locale, m } = useI18n()
  const isPublicArena = arena && !renderAction && !headingAction
  const [filterQuery, setFilterQuery] = useState('')
  const deferredFilterQuery = useDeferredValue(filterQuery)
  const [viewMode, setViewMode] = useState<ViewMode>('stream')
  const [inspectedId, setInspectedId] = useState<string | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const viewModeRef = useRef<HTMLDivElement | null>(null)
  const viewModeThumbRef = useRef<HTMLSpanElement | null>(null)
  const deferredData = useDeferredValue(data)
  const sheetData = deferredData ?? data
  const hasViewModeSwitch = isPublicArena && Boolean(sheetData?.entries.length)
  useSlidingIndicator(
    viewModeRef,
    viewModeThumbRef,
    viewMode,
    `${locale}:${hasViewModeSwitch}`,
  )

  const trimmedQuery = isPublicArena ? deferredFilterQuery.trim().toLowerCase() : ''
  const filteredEntries = useMemo(() => {
    if (!sheetData) return []
    if (!trimmedQuery) return sheetData.entries
    return sheetData.entries.filter((entry) => entry.display_name.toLowerCase().includes(trimmedQuery))
  }, [sheetData, trimmedQuery])

  const inspectedEntry = useMemo(() => {
    if (!isPublicArena || !data || !inspectedId) return null
    return data.entries.find((entry) => entry.client_id === inspectedId) ?? null
  }, [data, inspectedId, isPublicArena])

  // 公开区停用或新榜单不再包含该选手时立即清空选中 ID，避免切回公开页或切到其他榜时弹窗自行重开。
  if (inspectedId !== null && !inspectedEntry) {
    setInspectedId(null)
  }

  const inspectorOpen = Boolean(inspectedEntry)

  useEffect(() => {
    if (!isPublicArena || inspectorOpen) return
    const onSlashShortcut = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return
      const activeEl = document.activeElement
      if (
        activeEl instanceof HTMLInputElement
        || activeEl instanceof HTMLTextAreaElement
        || activeEl instanceof HTMLSelectElement
        || (activeEl instanceof HTMLElement && activeEl.isContentEditable)
      ) {
        return
      }
      if (searchInputRef.current) {
        event.preventDefault()
        searchInputRef.current.focus()
      }
    }
    window.addEventListener('keydown', onSlashShortcut)
    return () => window.removeEventListener('keydown', onSlashShortcut)
  }, [isPublicArena, inspectorOpen])

  const toggleInspect = useCallback((clientId: string) => {
    setInspectedId((current) => (current === clientId ? null : clientId))
  }, [])

  const closeInspector = useCallback(() => {
    setInspectedId(null)
  }, [])

  const tableLagging = Boolean(data && sheetData && sheetData !== data)
  const previous = sheetData && (loading || error || tableLagging || sheetData.board !== board || sheetData.period !== period)
  const isPendingSwitch = Boolean(quietSwitch && loading && data && (data.board !== board || data.period !== period))
  const generatedAt = sheetData?.generated_at ?? ''
  const isPrevious = Boolean(previous)
  const renderRowAction = useMemo(
    () => (renderAction ? (entry: Entry) => renderAction(entry, generatedAt, isPrevious) : undefined),
    [renderAction, generatedAt, isPrevious],
  )
  const cachedLabel = sheetData ? m.panel.cachedAt(sheetData.generated_at.slice(0, 19).replace('T', ' ')) : ''

  return (
    <div className="board-content" aria-busy={loading} data-switching={isPendingSwitch ? 'true' : undefined}>
      <div className="board-message" role="status" aria-live="polite" aria-atomic="true">
        {loading && !compactLoading && !quietSwitch && (
          <p>{m.panel.loadingStatus(m.periods[period], m.boards[board].label, !!previous)}</p>
        )}
        {error && <p>{m.panel.errorWithPrevious(error, !!data)}</p>}
      </div>
      {error && <button className="retry-button" type="button" onClick={retry}>{m.panel.retryButton}</button>}
      {!data && loading && (
        quietSwitch || compactLoading
          ? <div className="ranking-empty ranking-empty--placeholder" aria-hidden="true" />
          : (
            <div className="ranking-empty ranking-empty--standalone" data-board={board}>
              <span className="empty-label">{m.panel.loadingBadge}</span>
              <h2>{m.panel.loadingTitle}</h2>
            </div>
          )
      )}
      {!data && error && (
        <div className="ranking-empty ranking-empty--standalone" data-board={board}>
          <div className="empty-symbol" aria-hidden="true"><BrandMark /></div>
          <h2>{m.panel.errorTitle}</h2>
          <p>{m.panel.errorDetail}</p>
        </div>
      )}
      {data && (
        <>
          {isPublicArena && data.entries.length > 0 && !trimmedQuery && (
            <PodiumBento
              data={data}
              avatars={avatars}
              inspectedId={inspectedEntry?.client_id ?? null}
              onInspect={toggleInspect}
            />
          )}

          {sheetData && (
          <div className="leaderboard-result" data-board={sheetData.board}>
            <div className="board-heading">
              <div className="board-heading-main">
                <span className="board-heading-tile" aria-hidden="true">
                  <BoardIcon board={sheetData.board} />
                </span>
                <div className="board-heading-copy">
                  <h2>
                    {m.panel.heading(m.periods[sheetData.period], m.boards[sheetData.board].label)}
                    {previous && !(quietSwitch && (loading || tableLagging)) && <span className="previous-label">{m.panel.previousBadge}</span>}
                  </h2>
                  {headingAction ? (
                    <p>{m.panel.utcRange(sheetData.start, sheetData.end)}</p>
                  ) : (
                    <div className="board-heading-meta">
                      <p>{m.panel.utcRange(sheetData.start, sheetData.end)}</p>
                      {sheetData.generated_at && (
                        <UpdatedTime
                          generatedAt={sheetData.generated_at}
                          basisDate={sheetData.start}
                          className="board-updated-time"
                        />
                      )}
                    </div>
                  )}
                </div>
              </div>

              {headingAction ? (
                <div className="admin-board-generation">
                  {headingAction}
                  <p className="board-cached-at">{cachedLabel}</p>
                </div>
              ) : isPublicArena && sheetData.entries.length > 0 ? (
                <div className="sheet-command-cluster">
                  <div className="contender-search">
                    <SearchIcon className="contender-search-icon" />
                    <input
                      ref={searchInputRef}
                      type="search"
                      value={filterQuery}
                      onChange={(event) => setFilterQuery(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Escape' && filterQuery) {
                          event.stopPropagation()
                          setFilterQuery('')
                        }
                      }}
                      placeholder={m.panel.filterPlaceholder}
                      aria-label={m.panel.filterAria}
                    />
                    {filterQuery ? (
                      <button
                        type="button"
                        className="contender-search-clear"
                        aria-label={m.panel.clearFilterAria}
                        onClick={() => setFilterQuery('')}
                      >
                        <CloseIcon />
                      </button>
                    ) : (
                      <kbd className="contender-search-kbd" aria-hidden="true">/</kbd>
                    )}
                  </div>

                  <div
                    ref={viewModeRef}
                    className="view-mode-switch"
                    role="group"
                    aria-label={m.panel.viewModeLegend}
                  >
                    <span ref={viewModeThumbRef} className="sliding-thumb view-mode-thumb" aria-hidden="true" />
                    <button
                      type="button"
                      aria-pressed={viewMode === 'stream'}
                      onClick={() => setViewMode('stream')}
                    >
                      <StreamViewIcon />
                      {m.panel.viewStream}
                    </button>
                    <button
                      type="button"
                      aria-pressed={viewMode === 'bento'}
                      onClick={() => setViewMode('bento')}
                    >
                      <BentoGridIcon />
                      {m.panel.viewBento}
                    </button>
                  </div>
                </div>
              ) : null}
            </div>

            {sheetData.entries.length === 0 ? (
              <div className="ranking-empty">
                <div className="empty-symbol" aria-hidden="true">
                  <BrandMark />
                  <span className="empty-symbol-dot" />
                </div>
                <span className="empty-label">{m.panel.emptyBadge}</span>
                <h2>{m.panel.emptyTitle}</h2>
                <p>{m.panel.emptyLine1}<br />{m.panel.emptyLine2}</p>
              </div>
            ) : filteredEntries.length === 0 ? (
              <div className="filter-empty-state">
                <p>{m.panel.noFilterMatches(filterQuery.trim())}</p>
                <button type="button" className="retry-button" onClick={() => setFilterQuery('')}>
                  {m.panel.clearFilterAria}
                </button>
              </div>
            ) : isPublicArena && viewMode === 'bento' ? (
              <LeaderboardBentoGrid
                data={sheetData}
                entries={filteredEntries}
                avatars={avatars}
                inspectedId={inspectedEntry?.client_id ?? null}
                onInspect={toggleInspect}
              />
            ) : (
              <LeaderboardTable
                data={sheetData}
                entries={filteredEntries}
                avatars={avatars}
                inspectedId={isPublicArena ? (inspectedEntry?.client_id ?? null) : null}
                onInspect={isPublicArena ? toggleInspect : undefined}
                renderAction={renderRowAction}
              />
            )}

            <div className="ranking-bottom">
              {trimmedQuery ? (
                <span className="ranking-bottom-filter">
                  {m.panel.filteredCount(filteredEntries.length, sheetData.entries.length)}
                </span>
              ) : (
                <span className="ranking-bottom-count">
                  <span className="ranking-bottom-dot" aria-hidden="true" />
                  {m.panel.showingCount(sheetData.entries.length)}
                </span>
              )}
            </div>
          </div>
          )}

          {inspectedEntry && (
            <TelemetryInspector
              data={data}
              entry={inspectedEntry}
              avatars={avatars}
              onSelect={setInspectedId}
              onClose={closeInspector}
            />
          )}
        </>
      )}
    </div>
  )
}
