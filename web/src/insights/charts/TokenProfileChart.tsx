import { useMemo } from 'react'
import type { ChartData, ChartOptions } from 'chart.js'
import type { InsightsGranularity } from '../api'
import { formatAdaptivePercent, type TokenProfileMetric } from '../derive'
import { withAlpha } from '../palette'
import { InsightsLine } from './lifecycle'
import {
  computeTickStep,
  formatAxisNumber,
  formatBucketTooltipTitle,
  formatRatioAxisPercent,
  formatShortBucketLabel,
  useChartTheme,
} from './theme'

export interface TokenProfileChartProps {
  starts: readonly string[]
  partial: readonly boolean[]
  metric: TokenProfileMetric
  granularity: InsightsGranularity
  animationKey: string
  visualKey: string
  label: string
  inProgressLabel: string
  ariaLabel: string
}

export function TokenProfileChart({
  starts,
  partial,
  metric,
  granularity,
  animationKey,
  visualKey,
  label,
  inProgressLabel,
  ariaLabel,
}: TokenProfileChartProps) {
  const { theme, resolvedTheme } = useChartTheme()

  const data = useMemo<ChartData<'line', (number | null)[]>>(() => ({
    labels: starts.map((start, idx) => {
      const short = formatShortBucketLabel(start, granularity)
      return partial[idx] ? `${short}*` : short
    }),
    datasets: [
      {
        label,
        data: metric.values,
        borderColor: metric.color,
        backgroundColor: withAlpha(metric.color, 0.1),
        fill: 'start',
        borderWidth: 2,
        tension: 0.28,
        spanGaps: false,
        pointRadius: metric.values.map((val, idx) => (val === null ? 0 : partial[idx] ? 3.5 : 2)),
        pointHoverRadius: 4.5,
        pointBackgroundColor: partial.map((isPartial) => (isPartial ? theme.surfaceRaised : metric.color)),
        pointBorderColor: metric.color,
        pointBorderWidth: partial.map((isPartial) => (isPartial ? 2 : 1.5)),
      },
    ],
  }), [granularity, label, metric.color, metric.values, partial, starts, theme.surfaceRaised])

  const options = useMemo<ChartOptions<'line'>>(() => ({
    responsive: true,
    maintainAspectRatio: false,
    interaction: { mode: 'index', intersect: false },
    layout: { padding: { top: 4, right: 4, bottom: 0, left: 0 } },
    scales: {
      x: {
        type: 'category',
        grid: { display: false },
        border: { color: theme.line },
        ticks: {
          color: theme.subtle,
          font: { family: theme.fontFamily, size: 10 },
          autoSkip: true,
          autoSkipPadding: 14,
          maxTicksLimit: granularity === 'week' ? 5 : 4,
          maxRotation: 0,
        },
      },
      y: {
        type: 'linear',
        beginAtZero: false,
        afterDataLimits(scale) {
          if (!Number.isFinite(scale.min) || !Number.isFinite(scale.max)) {
            scale.min = 0
            scale.max = metric.kind === 'percent' ? 100 : 1
            return
          }
          if (scale.min < 0) scale.min = 0
          if (metric.boundedPercent && scale.max > 100) scale.max = 100
          if (scale.max - scale.min < 1e-9) {
            const val = scale.min
            if (val <= 0) {
              scale.min = 0
              scale.max = metric.kind === 'percent' ? 1 : 10
            } else {
              const pad = Math.max(val * 0.05, metric.kind === 'percent' ? 0.1 : 1)
              scale.min = Math.max(0, val - pad)
              scale.max = metric.boundedPercent ? Math.min(100, val + pad) : val + pad
            }
            return
          }
          // 自行计算与 grace: '12%' 等价的留白并再裁剪到有效范围，避免 Chart.js 追加 grace 后突破 100% 或跌破 0。
          const pad = ((scale.max - scale.min) / 2) * 0.12
          scale.min = Math.max(0, scale.min - pad)
          scale.max = metric.boundedPercent ? Math.min(100, scale.max + pad) : scale.max + pad
        },
        border: { display: false },
        grid: { color: theme.lineSubtle },
        ticks: {
          color: theme.subtle,
          font: { family: theme.fontFamily, size: 10 },
          maxTicksLimit: 4,
          callback(tickValue, _index, ticks) {
            const numeric = typeof tickValue === 'number' ? tickValue : Number(tickValue)
            if (!Number.isFinite(numeric)) return ''
            const step = computeTickStep(ticks)
            if (metric.kind === 'percent') {
              return formatRatioAxisPercent(numeric, step)
            }
            if (numeric > 0 && numeric < 1000 && step !== undefined && step < 1) {
              return String(Number(numeric.toFixed(step < 0.1 ? 2 : 1)))
            }
            return formatAxisNumber(numeric, 'tokens', false, step)
          },
        },
      },
    },
    plugins: {
      legend: { display: false },
      tooltip: {
        backgroundColor: theme.tooltipBg,
        titleColor: theme.tooltipText,
        bodyColor: theme.tooltipText,
        borderColor: theme.tooltipBorder,
        borderWidth: 1,
        cornerRadius: 11,
        padding: 10,
        boxPadding: 4,
        usePointStyle: true,
        titleFont: { family: theme.fontFamily, size: 11.5, weight: 700 },
        bodyFont: { family: theme.fontFamily, size: 11.5 },
        callbacks: {
          title(items) {
            const idx = items[0]?.dataIndex
            if (idx === undefined) return ''
            const start = starts[idx]
            if (!start) return ''
            return formatBucketTooltipTitle(start, granularity, Boolean(partial[idx]), inProgressLabel)
          },
          label(item) {
            const formatted = metric.bucketFormatted[item.dataIndex]
            if (formatted !== null && formatted !== undefined) {
              return ` ${label}: ${formatted}`
            }
            const val = item.parsed.y
            if (val === null || !Number.isFinite(val)) return ` ${label}: —`
            return metric.kind === 'percent'
              ? ` ${label}: ${formatAdaptivePercent(val)}`
              : ` ${label}: ${formatAxisNumber(val, 'tokens', false)}`
          },
        },
      },
    },
  }), [granularity, inProgressLabel, label, metric.boundedPercent, metric.bucketFormatted, metric.kind, partial, starts, theme])

  return (
    <div className="insights-chart-canvas insights-chart-canvas--profile">
      <InsightsLine
        data={data}
        options={options}
        animationKey={animationKey}
        visualKey={`${visualKey}:${resolvedTheme}`}
        aria-label={ariaLabel}
      />
    </div>
  )
}
