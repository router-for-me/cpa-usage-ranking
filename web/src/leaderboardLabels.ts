import type { Board, Period } from './api/leaderboards'
import type { MetricKind } from './formatMetrics'

export const BOARD_ORDER: readonly Board[] = ['usage', 'cost', 'cache', 'success', 'ttft']
export const PERIOD_ORDER: readonly Period[] = ['today', 'yesterday', 'week', 'month']
export const BOARD_METRIC_KINDS: Record<Board, MetricKind> = {
  usage: 'count',
  cost: 'currency',
  cache: 'percent',
  success: 'points',
  ttft: 'duration',
}
