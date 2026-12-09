import { useRef } from 'react'
import { useSlidingIndicator } from '../hooks/useKineticMotion'
import { useI18n, type Locale } from '../i18n'

const options: ReadonlyArray<{ value: Locale; label: string }> = [
  { value: 'en', label: 'EN' },
  { value: 'zh', label: '中文' },
]

export function LanguageSwitcher() {
  const { locale, setLocale, m } = useI18n()
  const containerRef = useRef<HTMLDivElement | null>(null)
  const thumbRef = useRef<HTMLSpanElement | null>(null)
  useSlidingIndicator(containerRef, thumbRef, locale)
  return (
    <div ref={containerRef} className="lang-switch" role="group" aria-label={m.nav.languageGroup}>
      <span ref={thumbRef} className="sliding-thumb lang-switch-thumb" aria-hidden="true" />
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={locale === option.value}
          aria-label={option.value === 'en' ? m.nav.switchToEn : m.nav.switchToZh}
          onClick={() => setLocale(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  )
}
