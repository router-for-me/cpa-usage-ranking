import '@testing-library/jest-dom/vitest'
import { cleanup } from '@testing-library/react'
import { afterEach } from 'vitest'
import { clearLeaderboardCache } from '../api/leaderboardCache'
import { DEFAULT_LOCALE, LOCALE_STORAGE_KEY, setLocale } from '../i18n'
import { resetSavedScrollPositions } from '../navigation'
import { DEFAULT_THEME_PREFERENCE, THEME_STORAGE_KEY, setThemePreference } from '../theme'

if (typeof HTMLDialogElement !== 'undefined' && !HTMLDialogElement.prototype.showModal) {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', '') }
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open') }
}

afterEach(() => {
  cleanup()
  clearLeaderboardCache()
  resetSavedScrollPositions()
  if (typeof window !== 'undefined') {
    setLocale(DEFAULT_LOCALE)
    window.localStorage.removeItem(LOCALE_STORAGE_KEY)
    setThemePreference(DEFAULT_THEME_PREFERENCE)
    window.localStorage.removeItem(THEME_STORAGE_KEY)
  }
})
