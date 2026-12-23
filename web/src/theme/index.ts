import { useSyncExternalStore } from 'react'

export type ThemePreference = 'auto' | 'light' | 'dark'
export type ResolvedTheme = 'light' | 'dark'

export const DEFAULT_THEME_PREFERENCE: ThemePreference = 'auto'
export const THEME_STORAGE_KEY = 'ranking_theme'
export const LIGHT_THEME_COLOR = '#f7f7f8'
export const DARK_THEME_COLOR = '#09090b'

const listeners = new Set<() => void>()
let memoryFallback: ThemePreference = DEFAULT_THEME_PREFERENCE
let memoryAuthoritative = false

export function isSupportedThemePreference(value: unknown): value is ThemePreference {
  return value === 'auto' || value === 'light' || value === 'dark'
}

export function getSystemTheme(): ResolvedTheme {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return 'light'
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

export function resolveTheme(preference: ThemePreference): ResolvedTheme {
  return preference === 'auto' ? getSystemTheme() : preference
}

function syncDocumentTheme(preference: ThemePreference, resolved: ResolvedTheme): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  if (root.dataset.theme !== resolved) {
    root.dataset.theme = resolved
  }
  if (root.dataset.themePreference !== preference) {
    root.dataset.themePreference = preference
  }
  if (root.style.colorScheme !== resolved) {
    root.style.colorScheme = resolved
  }
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
  const nextColor = resolved === 'dark' ? DARK_THEME_COLOR : LIGHT_THEME_COLOR
  if (meta && meta.content !== nextColor) {
    meta.content = nextColor
  }
}

export function getThemePreference(): ThemePreference {
  if (!memoryAuthoritative) {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        const stored = window.localStorage.getItem(THEME_STORAGE_KEY)
        const next = isSupportedThemePreference(stored) ? stored : DEFAULT_THEME_PREFERENCE
        memoryFallback = next
        syncDocumentTheme(next, resolveTheme(next))
        return next
      }
    } catch {
      // 存储不可用时回退到内存态，避免无痕模式或受限环境抛错。
    }
  }
  syncDocumentTheme(memoryFallback, resolveTheme(memoryFallback))
  return memoryFallback
}

export function getResolvedTheme(): ResolvedTheme {
  const preference = getThemePreference()
  return resolveTheme(preference)
}

export function setThemePreference(next: ThemePreference): void {
  if (!isSupportedThemePreference(next)) return
  const prevPreference = getThemePreference()
  const prevResolved = resolveTheme(prevPreference)
  memoryFallback = next
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(THEME_STORAGE_KEY, next)
      memoryAuthoritative = false
    } else {
      memoryAuthoritative = true
    }
  } catch {
    memoryAuthoritative = true
  }
  const nextResolved = resolveTheme(next)
  syncDocumentTheme(next, nextResolved)
  if (prevPreference !== next || prevResolved !== nextResolved) {
    listeners.forEach((listener) => listener())
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === THEME_STORAGE_KEY) {
      memoryAuthoritative = false
      const pref = getThemePreference()
      syncDocumentTheme(pref, resolveTheme(pref))
      listener()
    }
  }
  const mq = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)')
    : null
  const onMediaChange = () => {
    const pref = getThemePreference()
    syncDocumentTheme(pref, resolveTheme(pref))
    if (pref === 'auto') {
      listener()
    }
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', onStorage)
  }
  mq?.addEventListener('change', onMediaChange)
  return () => {
    listeners.delete(listener)
    if (typeof window !== 'undefined') {
      window.removeEventListener('storage', onStorage)
    }
    mq?.removeEventListener('change', onMediaChange)
  }
}

function getCombinedSnapshot(): string {
  const preference = getThemePreference()
  const resolved = resolveTheme(preference)
  return `${preference}:${resolved}`
}

export function useTheme(): {
  preference: ThemePreference
  resolved: ResolvedTheme
  setTheme: (next: ThemePreference) => void
} {
  const snapshot = useSyncExternalStore(
    subscribe,
    getCombinedSnapshot,
    () => `${DEFAULT_THEME_PREFERENCE}:light`,
  )
  const [preference, resolved] = snapshot.split(':') as [ThemePreference, ResolvedTheme]
  return { preference, resolved, setTheme: setThemePreference }
}

syncDocumentTheme(getThemePreference(), getResolvedTheme())
