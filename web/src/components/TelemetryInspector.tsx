import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { getCachedLeaderboard, getCachedParticipantSummary } from '../api/leaderboardCache'
import {
  fetchParticipantSummary,
  fetchSharedLeaderboard,
  type AvatarCatalog,
  type Board,
  type BoardSummary,
  type Entry,
  type Leaderboard,
  type ParticipantSummary,
} from '../api/leaderboards'
import { exactMetric, formatMetric, parseCurrencyCents } from '../formatMetrics'
import { useI18n } from '../i18n'
import { BOARD_METRIC_KINDS, BOARD_ORDER } from '../leaderboardLabels'
import { ChevronStepIcon, CloseIcon, RadarSparkIcon } from './BoardIcons'
import { SpotlightCard } from './KineticPrimitives'
import { Avatar } from './LeaderboardTable'

const BOARD_TONES: Record<Board, { tone: string; dotVar: string }> = {
  usage: { tone: 'violet', dotVar: 'var(--prism-violet-dot)' },
  cost: { tone: 'coral', dotVar: 'var(--prism-coral-dot)' },
  cache: { tone: 'teal', dotVar: 'var(--prism-teal-dot)' },
  success: { tone: 'emerald', dotVar: 'var(--prism-emerald-dot)' },
  ttft: { tone: 'sapphire', dotVar: 'var(--prism-sapphire-dot)' },
}

const ABSENT_RADAR_SCORE = 0.12

function radarPoint(axisIndex: number, radiusRatio: number, cx = 140, cy = 124, maxR = 72): [number, number] {
  const angle = ((-90 + axisIndex * 72) * Math.PI) / 180
  const r = maxR * radiusRatio
  return [Number((cx + Math.cos(angle) * r).toFixed(2)), Number((cy + Math.sin(angle) * r).toFixed(2))]
}

function buildPolygonPoints(scores: readonly number[]): string {
  return scores
    .map((score, index) => {
      const [x, y] = radarPoint(index, score)
      return `${x},${y}`
    })
    .join(' ')
}

// 静态提升五维雷达同心多边形与轴线几何，切人步进（< / >）时无需重复三角函数计算。
const RADAR_RINGS = [0.25, 0.5, 0.75, 1].map((ring) => ({
  ring,
  points: buildPolygonPoints([ring, ring, ring, ring, ring]),
}))

const RADAR_AXES: ReadonlyArray<{
  board: Board
  color: string
  anchor: 'middle' | 'start' | 'end'
  x: number
  y: number
  labelX: number
  labelY: number
}> = (
  [
    { board: 'usage', color: BOARD_TONES.usage.dotVar, anchor: 'middle', dx: 0, dy: -10 },
    { board: 'cost', color: BOARD_TONES.cost.dotVar, anchor: 'start', dx: 9, dy: 3 },
    { board: 'cache', color: BOARD_TONES.cache.dotVar, anchor: 'start', dx: 7, dy: 12 },
    { board: 'success', color: BOARD_TONES.success.dotVar, anchor: 'end', dx: -7, dy: 12 },
    { board: 'ttft', color: BOARD_TONES.ttft.dotVar, anchor: 'end', dx: -9, dy: 3 },
  ] as const
).map((axis, idx) => {
  const [x, y] = radarPoint(idx, 1)
  return {
    board: axis.board,
    color: axis.color,
    anchor: axis.anchor,
    x,
    y,
    labelX: Number((x + axis.dx).toFixed(2)),
    labelY: Number((y + axis.dy).toFixed(2)),
  }
})

function bigIntSqrtScore(value: bigint | null, max: bigint): number {
  if (value === null || value <= 0n || max <= 0n) return 0.14
  // 对跨数量级的 Token 与 USD 金额采用平方根压缩，兼顾头部与中腰部节点辨识度。
  const linear = Number((value * 10000n) / max) / 10000
  return Math.max(0.14, Math.min(1, Math.sqrt(linear)))
}

function scoreMetricAgainstSummary(board: Board, metric: string | null | undefined, summary: BoardSummary | null): number {
  if (metric == null) return ABSENT_RADAR_SCORE
  if (board === 'usage') {
    const val = /^\d+$/.test(metric) ? BigInt(metric) : null
    const max = summary && /^\d+$/.test(summary.max_metric) ? BigInt(summary.max_metric) : 0n
    return bigIntSqrtScore(val, max)
  }
  if (board === 'cost') {
    const val = parseCurrencyCents(metric)
    const max = summary ? (parseCurrencyCents(summary.max_metric) ?? 0n) : 0n
    return bigIntSqrtScore(val, max)
  }
  if (board === 'ttft') {
    const ms = Number.parseFloat(metric)
    if (!Number.isFinite(ms) || ms < 0 || !summary) return 0.14
    const minMs = Number.parseFloat(summary.min_metric)
    const maxMs = Number.parseFloat(summary.max_metric)
    if (!Number.isFinite(minMs) || !Number.isFinite(maxMs)) return 0.14
    if (maxMs <= minMs) return 1
    return Math.max(0.14, Math.min(1, 1 - ((ms - minMs) / (maxMs - minMs)) * 0.86))
  }
  const raw = Number.parseFloat(metric)
  if (!Number.isFinite(raw) || raw <= 0) return 0.14
  return Math.max(0.14, Math.min(1, raw / 100))
}

type BoardScoreIndex = {
  entriesById: Map<string, Entry>
  scoreFor: (clientId: string) => number
}

const scoreIndexCache = new WeakMap<Leaderboard, BoardScoreIndex>()

function getBoardScoreIndex(board: Board, leaderboard: Leaderboard): BoardScoreIndex {
  const cached = scoreIndexCache.get(leaderboard)
  if (cached) return cached
  const index = buildBoardScoreIndex(board, leaderboard)
  scoreIndexCache.set(leaderboard, index)
  return index
}

function buildBoardScoreIndex(board: Board, leaderboard: Leaderboard): BoardScoreIndex {
  const entriesById = new Map<string, Entry>()
  for (const candidate of leaderboard.entries) {
    entriesById.set(candidate.client_id, candidate)
  }

  if (board === 'usage') {
    let max = 0n
    for (const candidate of leaderboard.entries) {
      if (/^\d+$/.test(candidate.metric)) {
        const parsed = BigInt(candidate.metric)
        if (parsed > max) max = parsed
      }
    }
    return {
      entriesById,
      scoreFor: (clientId) => {
        const item = entriesById.get(clientId)
        if (!item) return ABSENT_RADAR_SCORE
        const val = /^\d+$/.test(item.metric) ? BigInt(item.metric) : null
        return bigIntSqrtScore(val, max)
      },
    }
  }

  if (board === 'cost') {
    let max = 0n
    for (const candidate of leaderboard.entries) {
      const parsed = parseCurrencyCents(candidate.metric)
      if (parsed !== null && parsed > max) max = parsed
    }
    return {
      entriesById,
      scoreFor: (clientId) => {
        const item = entriesById.get(clientId)
        if (!item) return ABSENT_RADAR_SCORE
        return bigIntSqrtScore(parseCurrencyCents(item.metric), max)
      },
    }
  }

  if (board === 'ttft') {
    let minMs = Number.POSITIVE_INFINITY
    let maxMs = Number.NEGATIVE_INFINITY
    let hasValid = false
    for (const candidate of leaderboard.entries) {
      const ms = Number.parseFloat(candidate.metric)
      if (Number.isFinite(ms) && ms >= 0) {
        hasValid = true
        if (ms < minMs) minMs = ms
        if (ms > maxMs) maxMs = ms
      }
    }
    return {
      entriesById,
      scoreFor: (clientId) => {
        const item = entriesById.get(clientId)
        if (!item) return ABSENT_RADAR_SCORE
        const ms = Number.parseFloat(item.metric)
        if (!Number.isFinite(ms) || ms < 0 || !hasValid) return 0.14
        if (maxMs <= minMs) return 1
        return Math.max(0.14, Math.min(1, 1 - ((ms - minMs) / (maxMs - minMs)) * 0.86))
      },
    }
  }

  return {
    entriesById,
    scoreFor: (clientId) => {
      const item = entriesById.get(clientId)
      if (!item) return ABSENT_RADAR_SCORE
      const raw = Number.parseFloat(item.metric)
      if (!Number.isFinite(raw) || raw <= 0) return 0.14
      return Math.max(0.14, Math.min(1, raw / 100))
    },
  }
}

function isSameWindow(
  a: { start: string; end: string | null },
  b: { start: string; end: string | null },
): boolean {
  return a.start === b.start && (a.end ?? null) === (b.end ?? null)
}

function isCompleteUnfilteredBoard(lb: Leaderboard): boolean {
  return !lb.query
    && !lb.has_more
    && lb.offset === 0
    && lb.total === lb.total_participants
    && lb.entries.length === lb.total_participants
}

function readCachedSinglePageSiblings(data: Leaderboard): {
  loaded: Partial<Record<Board, Leaderboard>>
  missingOrStale: Board[]
  allCompleteAndFresh: boolean
} {
  const loaded: Partial<Record<Board, Leaderboard>> = {}
  const missingOrStale: Board[] = []
  let allCompleteAndFresh = isCompleteUnfilteredBoard(data)
  for (const boardKey of BOARD_ORDER) {
    if (boardKey === data.board) continue
    const cached = getCachedLeaderboard(boardKey, data.period)
    if (cached && isSameWindow(cached.data, data) && isCompleteUnfilteredBoard(cached.data)) {
      loaded[boardKey] = cached.data
      if (!cached.fresh) {
        missingOrStale.push(boardKey)
        allCompleteAndFresh = false
      }
    } else {
      missingOrStale.push(boardKey)
      allCompleteAndFresh = false
    }
  }
  return { loaded, missingOrStale, allCompleteAndFresh }
}

function computeBenchmarkRatios(
  board: Board,
  selected: Entry,
  entries: Entry[],
  summary: BoardSummary | null,
): {
  selectedRatio: number
  leaderRatio: number
  medianRatio: number
  leaderValue: string
  medianValue: string
} {
  const leader = entries[0] ?? selected
  const midHighIndex = Math.floor(entries.length / 2)
  const midLowEntry = entries.length > 0 && entries.length % 2 === 0
    ? entries[midHighIndex - 1]
    : (entries[midHighIndex] ?? selected)
  const midHighEntry = entries[midHighIndex] ?? selected
  const isEvenPair = entries.length >= 2 && entries.length % 2 === 0

  if (board === 'usage' || board === 'cost') {
    const parseBig = (value: string) => (
      board === 'usage'
        ? (/^\d+$/.test(value) ? BigInt(value) : 0n)
        : (parseCurrencyCents(value) ?? 0n)
    )
    const leaderValue = summary ? summary.leader_metric : leader.metric
    const max = parseBig(summary ? summary.max_metric : leaderValue)
    const ratioOf = (parsed: bigint) => {
      if (max <= 0n || parsed <= 0n) return 0
      const r = Number((parsed * 1000n) / max) / 1000
      return Math.max(0.06, Math.min(1, r))
    }
    let medianValue: string
    let medianBig: bigint
    if (summary) {
      medianValue = summary.median_metric
      medianBig = parseBig(summary.median_metric)
    } else {
      const lowBig = parseBig(midLowEntry.metric)
      medianBig = isEvenPair ? (lowBig + parseBig(midHighEntry.metric) + 1n) / 2n : lowBig
      medianValue = !isEvenPair
        ? midLowEntry.metric
        : board === 'usage'
          ? medianBig.toString()
          : `${medianBig / 100n}.${String(medianBig % 100n).padStart(2, '0')}`
    }
    return {
      selectedRatio: ratioOf(parseBig(selected.metric)),
      leaderRatio: max > 0n ? 1 : 0,
      medianRatio: ratioOf(medianBig),
      leaderValue,
      medianValue,
    }
  }

  const nums = entries.map((e) => Number.parseFloat(e.metric)).filter((n) => Number.isFinite(n) && n >= 0)
  const selNum = Number.parseFloat(selected.metric)
  const leaderValue = summary ? summary.leader_metric : leader.metric
  const leadNum = Number.parseFloat(leaderValue)
  let medianValue: string
  let medNum: number
  if (summary) {
    medianValue = summary.median_metric
    medNum = Number.parseFloat(summary.median_metric)
  } else {
    const lowNum = Number.parseFloat(midLowEntry.metric)
    const highNum = Number.parseFloat(midHighEntry.metric)
    const canAverage = isEvenPair && Number.isFinite(lowNum) && Number.isFinite(highNum)
    medNum = canAverage ? (lowNum + highNum) / 2 : lowNum
    medianValue = canAverage ? medNum.toFixed(2) : midLowEntry.metric
  }

  if (board === 'ttft') {
    const min = summary ? Number.parseFloat(summary.min_metric) : (nums.length ? Math.min(...nums) : 0)
    const max = summary ? Number.parseFloat(summary.max_metric) : (nums.length ? Math.max(...nums) : 1)
    const speed = (v: number) => {
      if (!Number.isFinite(v)) return 0
      if (max <= min) return 1
      return Math.max(0.18, Math.min(1, 1 - ((v - min) / (max - min)) * 0.82))
    }
    return {
      selectedRatio: speed(selNum),
      leaderRatio: speed(leadNum),
      medianRatio: speed(medNum),
      leaderValue,
      medianValue,
    }
  }

  const max = summary ? Math.max(1, Number.parseFloat(summary.max_metric)) : Math.max(1, ...nums)
  const norm = (v: number) => (Number.isFinite(v) && v > 0 ? Math.max(0.06, Math.min(1, v / max)) : 0)
  return {
    selectedRatio: norm(selNum),
    leaderRatio: norm(leadNum),
    medianRatio: norm(medNum),
    leaderValue,
    medianValue,
  }
}

type RadarViewModel = {
  selectedScores: [number, number, number, number, number]
  selectedPolyPoints: string
  leaderPolyPoints: string | null
  showLeaderPoly: boolean
  tiles: Record<Board, { rank: number; metric: string } | null>
}

export function TelemetryInspector({
  data,
  entry,
  avatars,
  onSelect,
  onClose,
}: {
  data: Leaderboard
  entry: Entry
  avatars: AvatarCatalog | null
  onSelect: (clientId: string) => void
  onClose: () => void
}) {
  const { locale, m } = useI18n()
  const dialogRef = useRef<HTMLDialogElement | null>(null)
  const closeBtnRef = useRef<HTMLButtonElement | null>(null)
  const initialClientIdRef = useRef(entry.client_id)
  const currentIndex = data.entries.findIndex((item) => item.client_id === entry.client_id)
  const prevEntry = currentIndex > 0 ? data.entries[currentIndex - 1] : null
  const nextEntry = currentIndex >= 0 && currentIndex < data.entries.length - 1 ? data.entries[currentIndex + 1] : null

  const participantKey = `${data.board}/${data.period}/${data.generated_at}/${entry.client_id}`
  const snapshotKey = `${data.board}/${data.period}/${data.generated_at}`

  const [participantSummaryState, setParticipantSummaryState] = useState<{
    key: string
    summary: ParticipantSummary | null
  }>(() => {
    const cached = getCachedParticipantSummary(data.board, data.period, entry.client_id)
    if (cached && isSameWindow(cached.data, data)) {
      return { key: participantKey, summary: cached.data }
    }
    return { key: '', summary: null }
  })

  const [siblings, setSiblings] = useState<{ key: string; boards: Partial<Record<Board, Leaderboard>> }>(() => ({
    key: snapshotKey,
    boards: readCachedSinglePageSiblings(data).loaded,
  }))

  // 优先走轻量的 O(1) 单席位跨榜汇总接口（全榜分页下毫秒级返回任意名次选手的五维数据）；
  // 若本地已完整缓存单页 5 榜且新鲜则零网络请求直接渲染；若服务端未提供汇总端点且全榜仅一页，则平滑回退到同周期 5 榜拉取。
  useEffect(() => {
    const cachedSummary = getCachedParticipantSummary(data.board, data.period, entry.client_id)
    if (cachedSummary?.fresh && isSameWindow(cachedSummary.data, data)) {
      return
    }
    const siblingCache = readCachedSinglePageSiblings(data)
    if (siblingCache.allCompleteAndFresh) {
      return
    }

    const controller = new AbortController()
    let active = true

    void fetchParticipantSummary(data.board, data.period, entry.client_id, controller.signal)
      .then((summary) => {
        if (!active) return
        if (summary) {
          if (isSameWindow(summary, data)) {
            setParticipantSummaryState({ key: participantKey, summary })
          }
          return
        }
        // 仅当未筛选且全榜完整落在单页内、且服务端未提供单席位汇总接口时，回退至同周期 5 榜读取以兼容旧测试或降级服务。
        if (!isCompleteUnfilteredBoard(data) || siblingCache.missingOrStale.length === 0) return
        void Promise.allSettled(
          siblingCache.missingOrStale.map((boardKey) =>
            fetchSharedLeaderboard(boardKey, data.period, controller.signal).then((lb) => [boardKey, lb] as const),
          ),
        ).then((results) => {
          if (!active) return
          const merged: Partial<Record<Board, Leaderboard>> = { ...siblingCache.loaded }
          for (const item of results) {
            if (item.status === 'fulfilled') {
              const [boardKey, lb] = item.value
              if (isSameWindow(lb, data) && isCompleteUnfilteredBoard(lb)) {
                merged[boardKey] = lb
              }
            }
          }
          setSiblings({ key: snapshotKey, boards: merged })
        })
      })
      .catch(() => { /* 取消或网络错误保持单榜基准降级展示 */ })

    return () => {
      active = false
      controller.abort()
    }
  }, [data, entry.client_id, participantKey, snapshotKey])

  // 在绘制前同步调用 showModal() 进入 top-layer，与遮罩/弹窗淡入动画同帧启动，杜绝打开瞬间背景突闪黑屏；
  // 关闭时优先按打开时的选手 client_id 核对目标按钮，防止 SWR 刷新名次互换后因槽位复用把焦点交错给他人。
  useLayoutEffect(() => {
    const element = dialogRef.current
    if (!element) return
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const openedPodiumId = trigger?.dataset.podiumClientId ?? null
    // 点击整行非按钮区域时 activeElement 为 body，回退记录本次打开的选手 ID，关闭后可从该选手继续键盘导航。
    const openedListId = !openedPodiumId
      ? (trigger?.id.startsWith('participant-') ? trigger.id.slice('participant-'.length) : initialClientIdRef.current)
      : null
    if (!element.open) element.showModal()
    closeBtnRef.current?.focus({ preventScroll: true })
    return () => {
      if (element.open) element.close()
      let focusTarget: HTMLElement | null = null
      if (openedPodiumId) {
        const podiumCards = document.querySelectorAll<HTMLElement>('.podium-card[data-podium-client-id]')
        for (const card of podiumCards) {
          if (card.dataset.podiumClientId === openedPodiumId) {
            focusTarget = card
            break
          }
        }
        if (!focusTarget) {
          focusTarget = document.getElementById(`participant-${openedPodiumId}`)
        }
      } else if (openedListId) {
        focusTarget = document.getElementById(`participant-${openedListId}`)
      } else if (trigger && trigger !== document.body && trigger.isConnected) {
        focusTarget = trigger
      }
      if (focusTarget && focusTarget !== document.body && focusTarget.isConnected) {
        focusTarget.focus({ preventScroll: true })
      }
    }
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      } else if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
        return
      } else if (event.key === 'ArrowLeft' && prevEntry) {
        event.preventDefault()
        onSelect(prevEntry.client_id)
      } else if (event.key === 'ArrowRight' && nextEntry) {
        event.preventDefault()
        onSelect(nextEntry.client_id)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [nextEntry, onClose, onSelect, prevEntry])

  const kind = BOARD_METRIC_KINDS[data.board]
  const total = Math.max(1, data.total_participants || data.total || data.entries.length)
  const topPercent = Math.max(1, Math.min(100, Math.ceil((entry.rank * 100) / total)))
  const leader = data.top_entries[0] ?? data.entries[0] ?? entry

  const activeSummary = useMemo<ParticipantSummary | null>(() => {
    if (participantSummaryState.key === participantKey && participantSummaryState.summary) {
      return participantSummaryState.summary
    }
    const cached = getCachedParticipantSummary(data.board, data.period, entry.client_id)
    if (cached && isSameWindow(cached.data, data)) return cached.data
    return null
  }, [data, entry.client_id, participantKey, participantSummaryState])

  const radarModel = useMemo<RadarViewModel | null>(() => {
    if (activeSummary) {
      const selectedScores: [number, number, number, number, number] = [
        scoreMetricAgainstSummary('usage', activeSummary.standings.usage?.metric, activeSummary.board_summaries.usage),
        scoreMetricAgainstSummary('cost', activeSummary.standings.cost?.metric, activeSummary.board_summaries.cost),
        scoreMetricAgainstSummary('cache', activeSummary.standings.cache?.metric, activeSummary.board_summaries.cache),
        scoreMetricAgainstSummary('success', activeSummary.standings.success?.metric, activeSummary.board_summaries.success),
        scoreMetricAgainstSummary('ttft', activeSummary.standings.ttft?.metric, activeSummary.board_summaries.ttft),
      ]
      const refMetrics = activeSummary.reference_metrics
      const refLeaderId = activeSummary.reference_leader?.client_id ?? leader.client_id
      const leaderPolyPoints = refMetrics
        ? buildPolygonPoints([
          scoreMetricAgainstSummary('usage', refMetrics.usage, activeSummary.board_summaries.usage),
          scoreMetricAgainstSummary('cost', refMetrics.cost, activeSummary.board_summaries.cost),
          scoreMetricAgainstSummary('cache', refMetrics.cache, activeSummary.board_summaries.cache),
          scoreMetricAgainstSummary('success', refMetrics.success, activeSummary.board_summaries.success),
          scoreMetricAgainstSummary('ttft', refMetrics.ttft, activeSummary.board_summaries.ttft),
        ])
        : null
      return {
        selectedScores,
        selectedPolyPoints: buildPolygonPoints(selectedScores),
        leaderPolyPoints,
        showLeaderPoly: Boolean(leaderPolyPoints && entry.client_id !== refLeaderId),
        tiles: {
          usage: activeSummary.standings.usage,
          cost: activeSummary.standings.cost,
          cache: activeSummary.standings.cache,
          success: activeSummary.standings.success,
          ttft: activeSummary.standings.ttft,
        },
      }
    }

    if (!isCompleteUnfilteredBoard(data)) return null
    const cachedNow = readCachedSinglePageSiblings(data).loaded
    const fetchedNow = siblings.key === snapshotKey ? siblings.boards : null
    const combined: Partial<Record<Board, Leaderboard>> = {
      ...cachedNow,
      ...fetchedNow,
      [data.board]: data,
    }
    if (!BOARD_ORDER.every((boardKey) => Boolean(combined[boardKey]))) return null
    const full = combined as Record<Board, Leaderboard>
    const indices: Record<Board, BoardScoreIndex> = {
      usage: getBoardScoreIndex('usage', full.usage),
      cost: getBoardScoreIndex('cost', full.cost),
      cache: getBoardScoreIndex('cache', full.cache),
      success: getBoardScoreIndex('success', full.success),
      ttft: getBoardScoreIndex('ttft', full.ttft),
    }
    const selectedScores: [number, number, number, number, number] = [
      indices.usage.scoreFor(entry.client_id),
      indices.cost.scoreFor(entry.client_id),
      indices.cache.scoreFor(entry.client_id),
      indices.success.scoreFor(entry.client_id),
      indices.ttft.scoreFor(entry.client_id),
    ]
    const leaderPolyPoints = buildPolygonPoints([
      indices.usage.scoreFor(leader.client_id),
      indices.cost.scoreFor(leader.client_id),
      indices.cache.scoreFor(leader.client_id),
      indices.success.scoreFor(leader.client_id),
      indices.ttft.scoreFor(leader.client_id),
    ])
    const tileOf = (boardKey: Board) => {
      const found = indices[boardKey].entriesById.get(entry.client_id)
      return found ? { rank: found.rank, metric: found.metric } : null
    }
    return {
      selectedScores,
      selectedPolyPoints: buildPolygonPoints(selectedScores),
      leaderPolyPoints,
      showLeaderPoly: entry.client_id !== leader.client_id,
      tiles: {
        usage: tileOf('usage'),
        cost: tileOf('cost'),
        cache: tileOf('cache'),
        success: tileOf('success'),
        ttft: tileOf('ttft'),
      },
    }
  }, [activeSummary, data, entry.client_id, leader.client_id, siblings, snapshotKey])

  const benchmark = useMemo(
    () => (radarModel ? null : computeBenchmarkRatios(data.board, entry, data.entries, data.summary)),
    [radarModel, data.board, data.entries, data.summary, entry],
  )

  return (
    <dialog
      ref={dialogRef}
      className="telemetry-inspector-dialog"
      data-board={data.board}
      aria-label={m.inspector.regionAria}
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <SpotlightCard className="telemetry-inspector">
        <div className="inspector-topbar">
          <div className="inspector-eyebrow">
            <RadarSparkIcon className="inspector-eyebrow-icon" />
            <span>{m.boards[data.board].label}</span>
            <span className="inspector-percentile-pill">{m.inspector.percentileChip(topPercent)}</span>
          </div>
          <div className="inspector-controls">
            <button
              type="button"
              className="inspector-icon-btn"
              disabled={!prevEntry}
              aria-label={m.inspector.prevAria}
              onClick={() => prevEntry && onSelect(prevEntry.client_id)}
            >
              <ChevronStepIcon direction="prev" />
            </button>
            <button
              type="button"
              className="inspector-icon-btn"
              disabled={!nextEntry}
              aria-label={m.inspector.nextAria}
              onClick={() => nextEntry && onSelect(nextEntry.client_id)}
            >
              <ChevronStepIcon direction="next" />
            </button>
            <button
              ref={closeBtnRef}
              type="button"
              className="inspector-icon-btn inspector-close-btn"
              aria-label={m.inspector.closeAria}
              onClick={onClose}
            >
              <CloseIcon />
            </button>
          </div>
        </div>

        <div className="telemetry-inspector-scroll">
          <div className="inspector-hero">
            <div className="inspector-identity">
              <span className={`rank-number${entry.rank <= 3 ? ` rank-${entry.rank}` : ''}`} aria-hidden="true">
                {entry.rank}
              </span>
              <Avatar id={entry.avatar_id} url={entry.avatar_url} catalog={avatars} />
              <div className="inspector-identity-copy">
                <h3 className="inspector-name">{entry.display_name}</h3>
                <p className="inspector-exact-meta">
                  {m.inspector.exactLabel}: <strong>{exactMetric(entry.metric, kind, locale)}</strong>
                </p>
              </div>
            </div>
            <div className="inspector-primary-score" aria-hidden="true">
              <span className="inspector-primary-caption">{m.boards[data.board].metric}</span>
              <span className="inspector-primary-value">{formatMetric(entry.metric, kind, locale)}</span>
            </div>
          </div>

          {radarModel ? (
            <div className="inspector-radar-layout">
              <div className="inspector-radar-card">
                <div className="inspector-section-head">
                  <h4>{m.inspector.radarTitle}</h4>
                  <p>{m.inspector.radarSubtitle}</p>
                </div>
                <svg
                  className="prism-radar-svg"
                  viewBox="0 0 280 240"
                  role="img"
                  aria-label={m.inspector.radarAria}
                >
                  <defs>
                    <linearGradient id="prism-radar-fill" x1="0%" y1="0%" x2="100%" y2="100%">
                      <stop offset="0%" stopColor="var(--prism-violet-dot)" stopOpacity="0.26" />
                      <stop offset="50%" stopColor="var(--prism-coral-dot)" stopOpacity="0.22" />
                      <stop offset="100%" stopColor="var(--prism-teal-dot)" stopOpacity="0.28" />
                    </linearGradient>
                  </defs>
                  {RADAR_RINGS.map(({ ring, points }) => (
                    <polygon
                      key={ring}
                      points={points}
                      fill="none"
                      stroke="var(--line)"
                      strokeWidth={ring === 1 ? '1.2' : '1'}
                      strokeDasharray={ring < 1 ? '2 2' : undefined}
                    />
                  ))}
                  {RADAR_AXES.map((axis) => (
                    <g key={axis.board}>
                      <line x1="140" y1="124" x2={axis.x} y2={axis.y} stroke="var(--line)" strokeWidth="1" />
                      <text
                        x={axis.labelX}
                        y={axis.labelY}
                        textAnchor={axis.anchor}
                        className="radar-axis-label"
                      >
                        {m.inspector.axes[axis.board]}
                      </text>
                    </g>
                  ))}
                  {radarModel.showLeaderPoly && radarModel.leaderPolyPoints && (
                    <polygon
                      className="radar-leader-poly"
                      points={radarModel.leaderPolyPoints}
                      fill="rgba(240, 82, 40, 0.05)"
                      stroke="var(--prism-coral-dot)"
                      strokeWidth="1.4"
                      strokeDasharray="4 3"
                    />
                  )}
                  <polygon
                    className="radar-active-poly"
                    points={radarModel.selectedPolyPoints}
                    fill="url(#prism-radar-fill)"
                    stroke="var(--board-dot)"
                    strokeWidth="2.2"
                    strokeLinejoin="round"
                  />
                  {radarModel.selectedScores.map((score, idx) => {
                    const [x, y] = radarPoint(idx, score)
                    return (
                      <circle
                        key={RADAR_AXES[idx].board}
                        className="radar-vertex-dot"
                        cx={x}
                        cy={y}
                        r="4.2"
                        fill={RADAR_AXES[idx].color}
                        stroke="var(--surface-raised)"
                        strokeWidth="1.8"
                      />
                    )
                  })}
                </svg>
              </div>

              <div className="inspector-detail-bento">
                {BOARD_ORDER.map((boardKey, tileIdx) => {
                  const boardEntry = radarModel.tiles[boardKey]
                  const tileKind = BOARD_METRIC_KINDS[boardKey]
                  const { tone } = BOARD_TONES[boardKey]
                  const isCurrentBoard = boardKey === data.board
                  const barRatio = boardEntry ? radarModel.selectedScores[tileIdx] : 0
                  return (
                    <div
                      key={boardKey}
                      data-standing-board={boardKey}
                      className={`inspector-stat-tile inspector-stat-tile--${tone}${isCurrentBoard ? ' inspector-stat-tile--active' : ''}`}
                    >
                      <div className="inspector-stat-head">
                        <span className="inspector-stat-label">
                          <i className={`col-dot col-dot--${boardKey}`} aria-hidden="true" />
                          {m.boards[boardKey].label}
                        </span>
                        {boardEntry ? (
                          <span className="inspector-rank-badge">#{boardEntry.rank}</span>
                        ) : (
                          <span className="inspector-rank-badge inspector-rank-badge--unranked">{m.inspector.unranked}</span>
                        )}
                      </div>
                      <div className="inspector-stat-body">
                        <strong
                          className={`inspector-stat-value${boardEntry ? '' : ' metric-missing'}`}
                          title={boardEntry ? exactMetric(boardEntry.metric, tileKind, locale) : undefined}
                        >
                          {boardEntry ? formatMetric(boardEntry.metric, tileKind, locale) : '—'}
                        </strong>
                        <span className="inspector-stat-bar" aria-hidden="true">
                          <span style={{ '--tile-ratio': barRatio.toFixed(3) } as CSSProperties} />
                        </span>
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          ) : benchmark && (
            <div className="inspector-benchmark-card">
              <h4>{m.inspector.benchmarkTitle}</h4>
              <div className="benchmark-rows">
                <div className="benchmark-row">
                  <div className="benchmark-row-meta">
                    <span>{m.inspector.selectedNode}</span>
                    <strong>{formatMetric(entry.metric, kind, locale)}</strong>
                  </div>
                  <div className="benchmark-track" aria-hidden="true">
                    <span
                      className="benchmark-fill benchmark-fill--selected"
                      style={{ '--bench-ratio': benchmark.selectedRatio.toFixed(3) } as CSSProperties}
                    />
                  </div>
                </div>
                <div className="benchmark-row">
                  <div className="benchmark-row-meta">
                    <span>{m.inspector.leaderNode}</span>
                    <strong>{formatMetric(benchmark.leaderValue, kind, locale)}</strong>
                  </div>
                  <div className="benchmark-track" aria-hidden="true">
                    <span
                      className="benchmark-fill benchmark-fill--leader"
                      style={{ '--bench-ratio': benchmark.leaderRatio.toFixed(3) } as CSSProperties}
                    />
                  </div>
                </div>
                <div className="benchmark-row">
                  <div className="benchmark-row-meta">
                    <span>{m.inspector.medianNode}</span>
                    <strong>{formatMetric(benchmark.medianValue, kind, locale)}</strong>
                  </div>
                  <div className="benchmark-track" aria-hidden="true">
                    <span
                      className="benchmark-fill benchmark-fill--median"
                      style={{ '--bench-ratio': benchmark.medianRatio.toFixed(3) } as CSSProperties}
                    />
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      </SpotlightCard>
    </dialog>
  )
}
