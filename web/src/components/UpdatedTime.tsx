import { formatUtcDay } from '../formatMetrics'
import { useI18n } from '../i18n'

export function UpdatedTime({
  generatedAt,
  basisDate,
  className = 'insights-updated-time',
}: {
  generatedAt: string
  basisDate?: string | null
  className?: string
}) {
  const { locale, m } = useI18n()
  const instant = new Date(generatedAt)
  if (!Number.isFinite(instant.getTime())) return null
  const iso = instant.toISOString()
  const day = iso.slice(0, 10)
  const time = iso.slice(11, 19)
  return (
    <time className={className} dateTime={generatedAt} title={`${day} ${time} UTC`}>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
        <circle cx="12" cy="12" r="9" />
        <path d="M12 7v5l3 2" />
      </svg>
      <span aria-hidden="true">{m.insights.updatedAt(formatUtcDay(day, locale, basisDate), time.slice(0, 5))}</span>
      <span className="sr-only">{m.insights.updatedAt(day, time)}</span>
    </time>
  )
}
