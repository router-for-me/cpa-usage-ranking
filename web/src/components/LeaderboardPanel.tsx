import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { BentoGridIcon, BoardIcon, CloseIcon, SearchIcon, StreamViewIcon } from './BoardIcons'
import { BrandMark } from './Brand'
import { LeaderboardBentoGrid, LeaderboardTable } from './LeaderboardTable'
import { PaginationBar } from './PaginationBar'
import { PodiumBento } from './PodiumBento'
import { TelemetryInspector } from './TelemetryInspector'
import { UpdatedTime } from './UpdatedTime'
import { useSlidingIndicator } from '../hooks/useKineticMotion'
import { useLeaderboard } from '../hooks/useLeaderboard'
import type { Board, Entry, Period } from '../api/leaderboards'
import { useI18n } from '../i18n'

type ViewMode = 'stream' | 'bento'

const SERVER_SEARCH_DEBOUNCE_MS = 220

type PanelProps = {
  board: Board
  period: Period
  selectionVersion?: number
  page?: number
  limit?: number
  searchQuery?: string
  onPageChange?: (nextPage: number) => void
  onLimitChange?: (nextLimit: number) => void
  onSearchChange?: (nextQuery: string) => void
  onPrefetchPage?: (targetPage: number) => void
  renderAction?: (entry: Entry, generatedAt: string, stale: boolean) => ReactNode
  compactLoading?: boolean
  headingAction?: ReactNode
  arena?: boolean
}

export function LeaderboardPanel(props: PanelProps) {
  const [internalPage, setInternalPage] = useState(1)
  const [internalLimit, setInternalLimit] = useState(100)
  const [internalSearch, setInternalSearch] = useState('')
  const [scopeKey, setScopeKey] = useState(`${props.board}/${props.period}`)
  const currentScopeKey = `${props.board}/${props.period}`
  if (scopeKey !== currentScopeKey) {
    setScopeKey(currentScopeKey)
    if (props.page === undefined && internalPage !== 1) setInternalPage(1)
    if (props.searchQuery === undefined && internalSearch !== '') setInternalSearch('')
  }
  const page = props.page ?? internalPage
  const limit = props.limit ?? internalLimit
  const searchQuery = props.searchQuery ?? internalSearch
  const result = useLeaderboard(props.board, props.period, props.selectionVersion ?? 0, true, {
    page,
    limit,
    q: searchQuery,
  })
  return (
    <LeaderboardView
      {...props}
      page={page}
      limit={limit}
      searchQuery={searchQuery}
      onPageChange={props.onPageChange ?? setInternalPage}
      onLimitChange={props.onLimitChange ?? ((nextLimit) => { setInternalLimit(nextLimit); setInternalPage(1) })}
      onSearchChange={props.onSearchChange ?? ((nextQuery) => { setInternalSearch(nextQuery); setInternalPage(1) })}
      result={result}
    />
  )
}

export function LeaderboardView({
  board,
  period,
  page = 1,
  limit = 100,
  searchQuery = '',
  onPageChange,
  onLimitChange,
  onSearchChange,
  onPrefetchPage,
  renderAction,
  compactLoading = false,
  headingAction,
  arena = false,
  quietSwitch = false,
  result: { data, loading, error, avatars, retry },
}: PanelProps & { quietSwitch?: boolean; result: ReturnType<typeof useLeaderboard> }) {
  const { locale, m } = useI18n()
  const isPublicArena = arena && !renderAction && !headingAction
  const [filterInput, setFilterInput] = useState(searchQuery)
  const [syncedExternalQuery, setSyncedExternalQuery] = useState(searchQuery)
  if (syncedExternalQuery !== searchQuery) {
    setSyncedExternalQuery(searchQuery)
    setFilterInput(searchQuery)
  }

  const deferredFilterInput = useDeferredValue(filterInput)
  const [viewMode, setViewMode] = useState<ViewMode>('stream')
  const [inspectedId, setInspectedId] = useState<string | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const resultRef = useRef<HTMLDivElement | null>(null)
  const viewModeRef = useRef<HTMLDivElement | null>(null)
  const viewModeThumbRef = useRef<HTMLSpanElement | null>(null)
  const deferredData = useDeferredValue(data)
  const sheetData = deferredData ?? data

  // 当全榜仅一页且未触发服务端搜索时，直接在本地零延迟过滤；超过一页或已有服务端搜索时走全榜服务端搜索。
  const serverSearchRequired = Boolean(
    onSearchChange && (
      searchQuery !== ''
      || page > 1
      || (data && (data.has_more || data.offset > 0 || data.total_participants > data.entries.length))
    ),
  )

  useEffect(() => {
    if (!onSearchChange) return
    const trimmed = filterInput.trim()
    if (trimmed === searchQuery) return
    if (!serverSearchRequired && trimmed !== '') return
    if (trimmed === '') {
      onSearchChange('')
      return
    }
    const timer = window.setTimeout(() => {
      onSearchChange(trimmed)
    }, SERVER_SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [filterInput, onSearchChange, searchQuery, serverSearchRequired])

  const hasEntriesOrParticipants = Boolean(sheetData && (sheetData.entries.length > 0 || sheetData.total_participants > 0))
  const showSearchInput = (isPublicArena || Boolean(onSearchChange && renderAction)) && hasEntriesOrParticipants
  const hasViewModeSwitch = isPublicArena && hasEntriesOrParticipants
  useSlidingIndicator(
    viewModeRef,
    viewModeThumbRef,
    viewMode,
    `${locale}:${hasViewModeSwitch}`,
  )

  const trimmedLocalQuery = !serverSearchRequired ? deferredFilterInput.trim().toLowerCase() : ''
  const activeSearchLabel = serverSearchRequired ? (sheetData?.query ?? searchQuery) : deferredFilterInput.trim()
  const isFiltering = Boolean(activeSearchLabel)

  const filteredEntries = useMemo(() => {
    if (!sheetData) return []
    if (!trimmedLocalQuery) return sheetData.entries
    return sheetData.entries.filter((entry) => entry.display_name.toLowerCase().includes(trimmedLocalQuery))
  }, [sheetData, trimmedLocalQuery])

  const inspectedEntry = useMemo(() => {
    if (!isPublicArena || !data || !inspectedId) return null
    return data.entries.find((entry) => entry.client_id === inspectedId)
      ?? data.top_entries.find((entry) => entry.client_id === inspectedId)
      ?? null
  }, [data, inspectedId, isPublicArena])

  // 公开区停用或新榜单/新页不再包含该选手时立即清空选中 ID，避免切回公开页或切到其他榜时弹窗自行重开。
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

  const handlePageChange = useCallback((nextPage: number) => {
    if (!onPageChange) return
    onPageChange(nextPage)
    const sheetEl = resultRef.current
    if (sheetEl && typeof sheetEl.scrollIntoView === 'function') {
      const reduced = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
      const rect = sheetEl.getBoundingClientRect()
      if (rect.top < 0) {
        sheetEl.scrollIntoView({ behavior: reduced ? 'instant' : 'smooth', block: 'start' })
      }
    }
  }, [onPageChange])

  const clearSearch = useCallback(() => {
    setFilterInput('')
    if (searchQuery !== '' && onSearchChange) onSearchChange('')
  }, [onSearchChange, searchQuery])

  const tableLagging = Boolean(data && sheetData && sheetData !== data)
  const expectedOffset = (page - 1) * limit
  const normalizedSearchQuery = searchQuery.toLowerCase()
  const selectionMismatch = Boolean(
    sheetData && (
      sheetData.board !== board
      || sheetData.period !== period
      || (sheetData.query ?? '').toLowerCase() !== normalizedSearchQuery
      || (onPageChange && sheetData.offset !== expectedOffset)
    ),
  )
  const previous = sheetData && (loading || error || tableLagging || selectionMismatch)
  const isPendingSwitch = Boolean(
    quietSwitch && loading && data && (
      data.board !== board
      || data.period !== period
      || (data.query ?? '').toLowerCase() !== normalizedSearchQuery
      || (onPageChange && data.offset !== expectedOffset)
    ),
  )
  const generatedAt = sheetData?.generated_at ?? ''
  const isPrevious = Boolean(previous)
  const renderRowAction = useMemo(
    () => (renderAction ? (entry: Entry) => renderAction(entry, generatedAt, isPrevious) : undefined),
    [renderAction, generatedAt, isPrevious],
  )
  const cachedLabel = sheetData ? m.panel.cachedAt(sheetData.generated_at.slice(0, 19).replace('T', ' ')) : ''

  const effectiveTotal = sheetData
    ? (trimmedLocalQuery ? filteredEntries.length : sheetData.total)
    : 0
  const totalParticipants = sheetData ? sheetData.total_participants : 0
  const rangeStart = sheetData && filteredEntries.length > 0
    ? (trimmedLocalQuery ? 1 : sheetData.offset + 1)
    : 0
  const rangeEnd = sheetData && filteredEntries.length > 0
    ? (trimmedLocalQuery ? filteredEntries.length : sheetData.offset + filteredEntries.length)
    : 0
  const hasPodiumEntries = Boolean(data && (data.top_entries.length > 0 || data.entries.length > 0))
  const isEmptyBoard = Boolean(sheetData && sheetData.total_participants === 0 && sheetData.entries.length === 0 && !isFiltering)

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
          {isPublicArena && hasPodiumEntries && page === 1 && !filterInput.trim() && !searchQuery && (
            <PodiumBento
              data={data}
              avatars={avatars}
              inspectedId={inspectedEntry?.client_id ?? null}
              onInspect={toggleInspect}
            />
          )}

          {sheetData && (
          <div ref={resultRef} className="leaderboard-result" data-board={sheetData.board}>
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
                <div className="admin-board-heading-actions">
                  {showSearchInput && (
                    <div className="contender-search contender-search--admin">
                      <SearchIcon className="contender-search-icon" />
                      <input
                        ref={searchInputRef}
                        type="search"
                        value={filterInput}
                        onChange={(event) => setFilterInput(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === 'Escape' && filterInput) {
                            event.stopPropagation()
                            clearSearch()
                          } else if (event.key === 'Enter' && serverSearchRequired && onSearchChange) {
                            event.preventDefault()
                            onSearchChange(filterInput.trim())
                          }
                        }}
                        placeholder={m.panel.filterPlaceholder}
                        aria-label={m.panel.filterAria}
                      />
                      {filterInput && (
                        <button
                          type="button"
                          className="contender-search-clear"
                          aria-label={m.panel.clearFilterAria}
                          onClick={clearSearch}
                        >
                          <CloseIcon />
                        </button>
                      )}
                    </div>
                  )}
                  <div className="admin-board-generation">
                    {headingAction}
                    <p className="board-cached-at">{cachedLabel}</p>
                  </div>
                </div>
              ) : isPublicArena && hasEntriesOrParticipants ? (
                <div className="sheet-command-cluster">
                  <div className="contender-search">
                    <SearchIcon className="contender-search-icon" />
                    <input
                      ref={searchInputRef}
                      type="search"
                      value={filterInput}
                      onChange={(event) => setFilterInput(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Escape' && filterInput) {
                          event.stopPropagation()
                          clearSearch()
                        } else if (event.key === 'Enter' && serverSearchRequired && onSearchChange) {
                          event.preventDefault()
                          onSearchChange(filterInput.trim())
                        }
                      }}
                      placeholder={m.panel.filterPlaceholder}
                      aria-label={m.panel.filterAria}
                    />
                    {filterInput ? (
                      <button
                        type="button"
                        className="contender-search-clear"
                        aria-label={m.panel.clearFilterAria}
                        onClick={clearSearch}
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

            {isEmptyBoard ? (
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
                <p>{m.panel.noFilterMatches(activeSearchLabel || filterInput.trim())}</p>
                {isFiltering && (
                  <button type="button" className="retry-button" onClick={clearSearch}>
                    {m.panel.clearFilterAria}
                  </button>
                )}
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
              <div className="ranking-bottom-summary">
                {isFiltering ? (
                  <span className="ranking-bottom-filter">
                    {serverSearchRequired && effectiveTotal > filteredEntries.length && rangeStart > 0
                      ? m.panel.filteredRange(rangeStart, rangeEnd, effectiveTotal, totalParticipants)
                      : m.panel.filteredCount(effectiveTotal, totalParticipants)}
                  </span>
                ) : (
                  <span className="ranking-bottom-count">
                    <span className="ranking-bottom-dot" aria-hidden="true" />
                    {rangeStart > 0 && (sheetData.offset > 0 || sheetData.has_more || effectiveTotal > filteredEntries.length)
                      ? m.panel.showingRange(rangeStart, rangeEnd, effectiveTotal)
                      : m.panel.showingCount(effectiveTotal)}
                  </span>
                )}
              </div>

              {onPageChange && !trimmedLocalQuery && effectiveTotal > 0 && (
                <PaginationBar
                  page={page}
                  limit={limit}
                  total={effectiveTotal}
                  disabled={loading && selectionMismatch}
                  onPageChange={handlePageChange}
                  onLimitChange={onLimitChange}
                  onPrefetchPage={onPrefetchPage}
                />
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
