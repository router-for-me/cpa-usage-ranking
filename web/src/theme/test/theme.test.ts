import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DARK_THEME_COLOR,
  DEFAULT_THEME_PREFERENCE,
  LIGHT_THEME_COLOR,
  THEME_STORAGE_KEY,
  getResolvedTheme,
  getThemePreference,
  setThemePreference,
  useTheme,
} from '../index'

function mockMatchMedia(initialMatches: boolean) {
  let matches = initialMatches
  const changeListeners = new Set<() => void>()
  const stub = vi.fn().mockImplementation((query: string) => ({
    matches: query === '(prefers-color-scheme: dark)' ? matches : false,
    media: query,
    onchange: null,
    addEventListener: (_event: string, listener: () => void) => {
      changeListeners.add(listener)
    },
    removeEventListener: (_event: string, listener: () => void) => {
      changeListeners.delete(listener)
    },
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }))
  vi.stubGlobal('matchMedia', stub)
  return {
    setMatches(next: boolean) {
      matches = next
      changeListeners.forEach((fn) => fn())
    },
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  const meta = document.querySelector('meta[name="theme-color"]')
  meta?.remove()
})

describe('theme preference store', () => {
  it('defaults to auto and follows system color scheme', () => {
    const media = mockMatchMedia(false)
    expect(getThemePreference()).toBe(DEFAULT_THEME_PREFERENCE)
    expect(getResolvedTheme()).toBe('light')
    expect(document.documentElement.dataset.theme).toBe('light')
    expect(document.documentElement.dataset.themePreference).toBe('auto')
    expect(document.documentElement.style.colorScheme).toBe('light')

    media.setMatches(true)
    expect(getResolvedTheme()).toBe('dark')
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(document.documentElement.style.colorScheme).toBe('dark')
  })

  it('persists explicit light and dark choices and updates theme-color meta', () => {
    mockMatchMedia(false)
    const meta = document.createElement('meta')
    meta.name = 'theme-color'
    meta.content = LIGHT_THEME_COLOR
    document.head.appendChild(meta)

    setThemePreference('dark')
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark')
    expect(getThemePreference()).toBe('dark')
    expect(getResolvedTheme()).toBe('dark')
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(meta.content).toBe(DARK_THEME_COLOR)

    setThemePreference('light')
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('light')
    expect(getResolvedTheme()).toBe('light')
    expect(document.documentElement.dataset.theme).toBe('light')
    expect(meta.content).toBe(LIGHT_THEME_COLOR)
  })

  it('falls back to auto when storage holds an invalid value', () => {
    mockMatchMedia(true)
    window.localStorage.setItem(THEME_STORAGE_KEY, 'sepia')
    expect(getThemePreference()).toBe('auto')
    expect(getResolvedTheme()).toBe('dark')
  })

  it('keeps in-memory preference authoritative when localStorage writes throw and syncs across tabs via storage events', () => {
    mockMatchMedia(false)
    const { result } = renderHook(() => useTheme())
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError')
    })

    act(() => setThemePreference('dark'))
    expect(result.current.preference).toBe('dark')
    expect(result.current.resolved).toBe('dark')
    expect(document.documentElement.dataset.theme).toBe('dark')

    setItemSpy.mockRestore()
    window.localStorage.setItem(THEME_STORAGE_KEY, 'light')
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: THEME_STORAGE_KEY, newValue: 'light' }))
    })
    expect(result.current.preference).toBe('light')
    expect(result.current.resolved).toBe('light')
    expect(document.documentElement.dataset.theme).toBe('light')
  })
})
