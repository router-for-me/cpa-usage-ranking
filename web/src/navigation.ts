import { useSyncExternalStore } from 'react'

const routes = new Set(['/', '/insights', '/admin/login', '/admin/leaderboards', '/admin/users', '/admin/accounts'])
const changed = 'ranking:navigation'
const savedGroupScrollY = new Map<string, number>()
let navVersion = 0
let pendingScrollTop: number | null = null

function routeGroupOf(pathname: string): 'leaderboards' | 'insights' | 'admin' {
  if (pathname === '/insights') return 'insights'
  if (pathname.startsWith('/admin/')) return 'admin'
  return 'leaderboards'
}

const subscribe = (listener: () => void) => {
  window.addEventListener('popstate', listener)
  window.addEventListener(changed, listener)
  return () => { window.removeEventListener('popstate', listener); window.removeEventListener(changed, listener) }
}

function normalizePathname(pathname: string) {
  if (pathname.length > 1) pathname = pathname.replace(/\/+$/, '') || '/'
  return pathname === '/admin' ? '/admin/leaderboards' : pathname
}

function parseAppTarget(target: string): { pathname: string; href: string } | null {
  try {
    const url = new URL(target, window.location.origin)
    if (url.origin !== window.location.origin) return null
    const pathname = normalizePathname(url.pathname)
    if (!routes.has(pathname)) return null
    return { pathname, href: `${pathname}${url.search}${url.hash}` }
  } catch {
    return null
  }
}

export function usePathname() {
  return useSyncExternalStore(subscribe, () => normalizePathname(window.location.pathname))
}

export function useNavigationVersion() {
  return useSyncExternalStore(subscribe, () => navVersion)
}

export function consumePendingScrollTop(): number | null {
  const top = pendingScrollTop
  pendingScrollTop = null
  return top
}

export function navigate(path: string, replace = false) {
  const parsed = parseAppTarget(path)
  if (!parsed) throw new Error('Unknown application route')
  const currentPathname = normalizePathname(window.location.pathname)
  const current = `${currentPathname}${window.location.search}${window.location.hash}`
  if (current !== parsed.href || window.location.pathname !== parsed.pathname) {
    const fromGroup = routeGroupOf(currentPathname)
    const toGroup = routeGroupOf(parsed.pathname)
    if (fromGroup !== toGroup) {
      savedGroupScrollY.set(fromGroup, window.scrollY)
    }
    pendingScrollTop = fromGroup !== toGroup ? (savedGroupScrollY.get(toGroup) ?? 0) : 0
    navVersion += 1
    window.history[replace ? 'replaceState' : 'pushState']({}, '', parsed.href)
    window.dispatchEvent(new Event(changed))
  }
}

export function resetSavedScrollPositions() {
  savedGroupScrollY.clear()
  pendingScrollTop = null
}

export function isAppRoute(path: string) { return parseAppTarget(path) !== null }
