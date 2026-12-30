import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  getCachedAvatarCatalog,
  getCachedLeaderboard,
  isSameLeaderboardSnapshot,
  joinInFlightPrefetch,
  leaderboardCacheKey,
  loadSharedAvatarCatalog,
  normalizeQueryPart,
} from '../api/leaderboardCache'
import { fetchAvatarCatalog, fetchLeaderboard } from '../api/leaderboards'
import type { AvatarCatalog, Board, Leaderboard, LeaderboardQuery, Period } from '../api/leaderboards'
import { formatLocalizedError, useI18n } from '../i18n'

type Result = { key: string; data: Leaderboard | null; failed: boolean; error: unknown }

export function useLeaderboard(
  board: Board,
  period: Period,
  selectionVersion: number,
  enabled = true,
  query?: LeaderboardQuery,
) {
  const { locale } = useI18n()
  const norm = normalizeQueryPart(query)
  const stableQuery = useMemo<LeaderboardQuery>(
    () => ({ page: norm.page, limit: norm.limit, q: norm.q }),
    [norm.page, norm.limit, norm.q],
  )
  const cacheKey = leaderboardCacheKey(board, period, stableQuery)
  const scope = `${cacheKey}/${selectionVersion}`
  const [retryState, setRetryState] = useState<{ scope: string; count: number }>({ scope: '', count: 0 })
  const attempt = retryState.scope === scope ? retryState.count : 0
  const key = `${scope}/${attempt}`

  const [result, setResult] = useState<Result>(() => {
    const cached = enabled ? getCachedLeaderboard(board, period, undefined, stableQuery) : null
    return cached
      ? { key, data: cached.data, failed: false, error: null }
      : { key: '', data: null, failed: false, error: null }
  })
  const [avatars, setAvatars] = useState<AvatarCatalog | null>(() => getCachedAvatarCatalog())

  // 正常切换/翻页命中内存缓存时，在提交 DOM 前同步对齐 state，既实现 0ms 瞬切，又保证后续冷切换回退基准始终一致。
  const canUseCache = enabled && attempt === 0
  if (canUseCache && result.key !== key) {
    const cached = getCachedLeaderboard(board, period, undefined, stableQuery)
    if (cached) {
      setResult({ key, data: cached.data, failed: false, error: null })
    }
  }
  const effectiveAvatars = avatars ?? getCachedAvatarCatalog()

  useEffect(() => {
    if (!enabled) return
    const cached = canUseCache ? getCachedLeaderboard(board, period, Date.now(), stableQuery) : null
    if (cached?.fresh) return

    const controller = new AbortController()
    let active = true
    // 冷切换与 SWR 过期静默校验均复用同键在途预取，避免重复 GET 及迟到旧响应覆盖缓存。
    const inFlight = canUseCache ? joinInFlightPrefetch(board, period, controller.signal, stableQuery) : null
    const request = inFlight ?? fetchLeaderboard(board, period, controller.signal, stableQuery)
    // 选择变化、翻页、搜索、重试和卸载都取消旧请求；即使服务忽略取消也不接纳旧响应。
    request.then((data) => {
      if (!active) return
      setResult((previous) => (
        previous.key === key && !previous.failed && isSameLeaderboardSnapshot(previous.data, data)
          ? previous
          : { key, data, failed: false, error: null }
      ))
    }).catch((error: unknown) => {
      if (!active) return
      // SWR 后台静默校验失败时保留已展示的缓存快照，不打断浏览。
      if (cached) return
      setResult((previous) => ({ key, data: previous.data, failed: true, error }))
    })
    return () => { active = false; controller.abort() }
  }, [board, period, stableQuery, key, enabled, canUseCache])

  useEffect(() => {
    if (!enabled || effectiveAvatars) return
    const controller = new AbortController()
    let active = true
    loadSharedAvatarCatalog(fetchAvatarCatalog, controller.signal)
      .then((catalog) => { if (active) setAvatars(catalog) })
      .catch(() => { /* 无目录时显示中性头像，不影响榜单。 */ })
    return () => { active = false; controller.abort() }
  }, [enabled, effectiveAvatars, key])

  const loading = result.key !== key
  const error = loading || !result.failed ? null : formatLocalizedError(result.error, (m) => m.leaderboardErrors.generic, locale)
  const retry = useCallback(() => {
    setRetryState((prev) => (prev.scope === scope ? { scope, count: prev.count + 1 } : { scope, count: 1 }))
  }, [scope])
  return { data: result.data, loading, error, avatars: effectiveAvatars, retry }
}
