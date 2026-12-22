import { useRef } from 'react'
import { useSlidingIndicator } from '../hooks/useKineticMotion'
import { useI18n } from '../i18n'
import { useTheme, type ThemePreference } from '../theme'

function MonitorIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <rect x="3" y="3" width="18" height="13" rx="2" />
      <path d="M12 16v5m-4 0h8" />
    </svg>
  )
}

function SunIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2m0 16v2M2 12h2m16 0h2M4.93 4.93l1.42 1.42m11.3 11.3 1.42 1.42m0-14.14-1.42 1.42M6.35 17.65l-1.42 1.42" />
    </svg>
  )
}

function MoonIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M20.9 13a9 9 0 0 1-9.9-9.9A9 9 0 1 0 20.9 13Z" />
    </svg>
  )
}

const OPTIONS: ReadonlyArray<{ value: ThemePreference }> = [
  { value: 'auto' },
  { value: 'light' },
  { value: 'dark' },
]

function ThemeOptionIcon({ value }: { value: ThemePreference }) {
  if (value === 'auto') return <MonitorIcon />
  if (value === 'light') return <SunIcon />
  return <MoonIcon />
}

export function ThemeSwitcher() {
  const { preference, setTheme } = useTheme()
  const { m } = useI18n()
  const containerRef = useRef<HTMLDivElement | null>(null)
  const thumbRef = useRef<HTMLSpanElement | null>(null)
  useSlidingIndicator(containerRef, thumbRef, preference)

  const labels: Record<ThemePreference, { short: string; aria: string }> = {
    auto: { short: m.nav.themeAuto, aria: m.nav.switchToAutoTheme },
    light: { short: m.nav.themeLight, aria: m.nav.switchToLightTheme },
    dark: { short: m.nav.themeDark, aria: m.nav.switchToDarkTheme },
  }

  return (
    <div ref={containerRef} className="theme-switch" role="group" aria-label={m.nav.themeGroup}>
      <span ref={thumbRef} className="sliding-thumb theme-switch-thumb" aria-hidden="true" />
      {OPTIONS.map((option) => (
        <button
          key={option.value}
          type="button"
          data-theme-option={option.value}
          aria-pressed={preference === option.value}
          aria-label={labels[option.value].aria}
          title={labels[option.value].short}
          onClick={() => setTheme(option.value)}
        >
          <ThemeOptionIcon value={option.value} />
        </button>
      ))}
    </div>
  )
}
