import { useI18n } from '../../i18n'
import type { ModelsResponse } from '../api'

export function PeriodRange({ models }: { models: ModelsResponse | null }) {
  const { m } = useI18n()
  if (!models?.starts.length) return null

  // 跟随已展示的快照；末桶可能是尚未结束的本周，截止日取 UTC 今天。
  const dates = `${models.starts[0]} – ${models.today} UTC`
  return (
    <span className="insights-meta-chip" title={dates}>
      {models.granularity === 'week' ? m.insights.range52w : m.insights.range30d}
      <span className="sr-only"> ({dates})</span>
    </span>
  )
}
