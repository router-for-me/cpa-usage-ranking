import { useMemo } from 'react'
import type { ChartData, ChartOptions, TooltipItem } from 'chart.js'
import type { InsightsGranularity, InsightsRankBy } from '../api'
import type { ScaleMode, TopModelsChartData, ValueMode } from '../derive'
import { withAlpha } from '../palette'
import { InsightsBar } from './lifecycle'
import {
  computeLogAxisMin,
  formatAxisNumber,
  formatBucketTitle,
  formatMetricValue,
  formatShortBucketLabel,
  readChartTheme,
} from './theme'

export interface StackedBarProps {
  chartData: TopModelsChartData
  granularity: InsightsGranularity
  rankBy: InsightsRankBy
  valueMode: ValueMode
  scaleMode: ScaleMode
  animationKey: string
  visualKey: string
  inProgressLabel: string
  totalLabel: string
  ariaLabel: string
}

export function StackedBar({
  chartData,
  granularity,
  rankBy,
  valueMode,
  scaleMode,
  animationKey,
  visualKey,
  inProgressLabel,
  totalLabel,
  ariaLabel,
}: StackedBarProps) {
  const theme = useMemo(() => readChartTheme(), [])
  const isPercent = valueMode === 'percent'
  const isLog = scaleMode === 'log'

  const data = useMemo<ChartData<'bar', (number | null)[]>>(() => {
    const labels = chartData.starts.map((start, idx) => {
      const short = formatShortBucketLabel(start, granularity)
      return chartData.partial[idx] ? `${short}*` : short
    })

    return {
      labels,
      datasets: chartData.series.map((seriesItem) => ({
        label: seriesItem.label,
        data: seriesItem.values,
        backgroundColor: chartData.partial.map((isPartial) =>
          withAlpha(seriesItem.color, isPartial ? 0.42 : 0.88),
        ),
        hoverBackgroundColor: chartData.partial.map((isPartial) =>
          withAlpha(seriesItem.color, isPartial ? 0.62 : 1),
        ),
        borderColor: chartData.partial.map((isPartial) =>
          isPartial ? withAlpha(seriesItem.color, 0.92) : 'transparent',
        ),
        borderWidth: chartData.partial.map((isPartial) => (isPartial ? 1.25 : 0)),
        borderRadius: 2,
        borderSkipped: false,
        stack: 'models',
        maxBarThickness: granularity === 'week' ? 18 : 26,
      })),
    }
  }, [chartData, granularity])

  const logMin = useMemo(() => {
    if (!isLog) return undefined
    const allValues: (number | null)[] = []
    for (const s of chartData.series) {
      for (const v of s.values) allValues.push(v)
    }
    return computeLogAxisMin(allValues)
  }, [chartData.series, isLog])

  const options = useMemo<ChartOptions<'bar'>>(() => ({
    responsive: true,
    maintainAspectRatio: false,
    interaction: {
      mode: 'index',
      intersect: false,
    },
    layout: {
      padding: { top: 4, right: 4, bottom: 0, left: 0 },
    },
    scales: {
      x: {
        type: 'category',
        stacked: true,
        grid: { display: false },
        border: { color: theme.line },
        ticks: {
          color: theme.subtle,
          font: { family: theme.fontFamily, size: 11 },
          autoSkip: true,
          maxTicksLimit: granularity === 'week' ? 12 : 10,
          maxRotation: 0,
        },
      },
      y: {
        type: isLog ? 'logarithmic' : 'linear',
        stacked: true,
        beginAtZero: !isLog,
        min: isLog ? logMin : 0,
        max: isPercent ? 100 : undefined,
        border: { display: false },
        grid: {
          color(ctx) {
            if (isLog && ctx.tick && !ctx.tick.major) return 'transparent'
            return theme.lineSubtle
          },
        },
        ticks: {
          color: theme.subtle,
          font: { family: theme.fontFamily, size: 11 },
          maxTicksLimit: 6,
          callback(tickValue) {
            const numeric = typeof tickValue === 'number' ? tickValue : Number(tickValue)
            if (isLog) {
              // 对数坐标仅标注 10 的整数次幂刻度，保持纵轴清爽。
              const exp = Math.log10(numeric)
              if (!Number.isFinite(exp) || Math.abs(exp - Math.round(exp)) > 1e-4) {
                return null
              }
            }
            return formatAxisNumber(numeric, rankBy, isPercent)
          },
        },
      },
    },
    plugins: {
      legend: {
        display: true,
        position: 'bottom',
        align: 'start',
        labels: {
          color: theme.muted,
          font: { family: theme.fontFamily, size: 11.5, weight: 500 },
          boxWidth: 10,
          boxHeight: 10,
          padding: 12,
          usePointStyle: true,
          pointStyle: 'circle',
        },
      },
      tooltip: {
        backgroundColor: theme.tooltipBg,
        titleColor: theme.tooltipText,
        bodyColor: theme.tooltipText,
        footerColor: theme.tooltipText,
        borderColor: theme.tooltipBorder,
        borderWidth: 1,
        cornerRadius: 12,
        padding: 12,
        boxPadding: 5,
        usePointStyle: true,
        titleFont: { family: theme.fontFamily, size: 12, weight: 700 },
        bodyFont: { family: theme.fontFamily, size: 12 },
        footerFont: { family: theme.fontFamily, size: 12, weight: 700 },
        filter(item: TooltipItem<'bar'>) {
          const val = item.parsed.y
          return val !== null && Number.isFinite(val) && val > 0
        },
        itemSort(a: TooltipItem<'bar'>, b: TooltipItem<'bar'>) {
          return (b.parsed.y ?? 0) - (a.parsed.y ?? 0)
        },
        callbacks: {
          title(items) {
            const idx = items[0]?.dataIndex
            if (idx === undefined) return ''
            const start = chartData.starts[idx]
            if (!start) return ''
            const base = formatBucketTitle(start, granularity)
            return chartData.partial[idx] ? `${base} · ${inProgressLabel}` : base
          },
          label(item) {
            const ds = chartData.series[item.datasetIndex]
            const raw = ds?.rawValues[item.dataIndex] ?? null
            const yVal = item.parsed.y
            if (isPercent) {
              const pctText = yVal !== null ? `${yVal.toFixed(1)}%` : '—'
              return raw !== null
                ? ` ${item.dataset.label}: ${pctText} (${formatMetricValue(raw, rankBy)})`
                : ` ${item.dataset.label}: ${pctText}`
            }
            return ` ${item.dataset.label}: ${formatMetricValue(raw, rankBy)}`
          },
          footer(items) {
            const idx = items[0]?.dataIndex
            if (idx === undefined) return ''
            const rawTotal = chartData.bucketTotalsRaw[idx] ?? null
            if (isPercent) {
              const visiblePct = items.reduce((acc, item) => acc + (item.parsed.y ?? 0), 0)
              const formattedTotal = formatMetricValue(rawTotal, rankBy)
              return `${totalLabel}: ${visiblePct.toFixed(1)}% (${formattedTotal})`
            }
            return `${totalLabel}: ${formatMetricValue(rawTotal, rankBy)}`
          },
        },
      },
    },
  }), [chartData, granularity, inProgressLabel, isLog, isPercent, logMin, rankBy, theme, totalLabel])

  return (
    <div className="insights-chart-canvas insights-chart-canvas--bar">
      <InsightsBar
        data={data}
        options={options}
        animationKey={animationKey}
        visualKey={visualKey}
        aria-label={ariaLabel}
      />
    </div>
  )
}
