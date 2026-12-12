import { useMemo } from 'react'
import type { ChartData, ChartOptions, TooltipItem } from 'chart.js'
import { formatCount } from '../../formatMetrics'
import type { InsightsGranularity } from '../api'
import { parseBigInt, type TokenCompositionData, type TokenCompositionSegment } from '../derive'
import { CACHE_HIT_LINE_COLOR, withAlpha } from '../palette'
import { InsightsCombo } from './lifecycle'
import {
  formatBucketTitle,
  formatShortBucketLabel,
  readChartTheme,
} from './theme'

export interface TokenCompositionChartProps {
  chartData: TokenCompositionData
  granularity: InsightsGranularity
  animationKey: string
  visualKey: string
  inProgressLabel: string
  totalLabel: string
  cacheHitLabel: string
  ariaLabel: string
  legendAriaLabel: string
}

function getSegmentRawCount(
  item: TooltipItem<'bar' | 'line'>,
  visibleSegments: readonly TokenCompositionSegment[],
): bigint | null {
  const segment = visibleSegments[item.datasetIndex - 1]
  const raw = segment?.rawValues[item.dataIndex] ?? null
  return parseBigInt(raw)
}

function formatSegmentPercent(pct: number | null, rawCount: bigint | null): string {
  if (pct === null || !Number.isFinite(pct)) return '—'
  if ((rawCount !== null && rawCount > 0n && pct < 0.1) || (pct > 0 && pct < 0.1)) {
    return '<0.1%'
  }
  return `${pct.toFixed(1)}%`
}

export function TokenCompositionChart({
  chartData,
  granularity,
  animationKey,
  visualKey,
  inProgressLabel,
  totalLabel,
  cacheHitLabel,
  ariaLabel,
  legendAriaLabel,
}: TokenCompositionChartProps) {
  const theme = useMemo(() => readChartTheme(), [])

  const visibleSegments = useMemo(
    () => chartData.segments.filter((segment) => segment.key !== 'other' || chartData.hasOtherSegment),
    [chartData.hasOtherSegment, chartData.segments],
  )

  const data = useMemo<ChartData<'bar' | 'line', (number | null)[]>>(() => {
    const labels = chartData.starts.map((start, idx) => {
      const short = formatShortBucketLabel(start, granularity)
      return chartData.partial[idx] ? `${short}*` : short
    })

    const lineDataset = {
      type: 'line' as const,
      label: cacheHitLabel,
      yAxisID: 'y1',
      order: 0,
      data: chartData.cacheHitRates,
      borderColor: CACHE_HIT_LINE_COLOR,
      backgroundColor: CACHE_HIT_LINE_COLOR,
      borderWidth: 2,
      tension: 0.28,
      spanGaps: false,
      pointRadius: chartData.cacheHitRates.map((val, idx) => (
        val === null ? 0 : chartData.partial[idx] ? 3.8 : 2.4
      )),
      pointHoverRadius: 5,
      pointBackgroundColor: chartData.partial.map((isPartial) => (
        isPartial ? '#ffffff' : CACHE_HIT_LINE_COLOR
      )),
      pointBorderColor: CACHE_HIT_LINE_COLOR,
      pointBorderWidth: chartData.partial.map((isPartial) => (isPartial ? 2 : 1.5)),
    }

    const barDatasets = visibleSegments.map((segment) => ({
      type: 'bar' as const,
      label: segment.label,
      yAxisID: 'y',
      order: 1,
      stack: 'composition',
      data: segment.values,
      backgroundColor: chartData.partial.map((isPartial) =>
        withAlpha(segment.color, isPartial ? 0.42 : 0.88),
      ),
      hoverBackgroundColor: chartData.partial.map((isPartial) =>
        withAlpha(segment.color, isPartial ? 0.62 : 1),
      ),
      borderColor: chartData.partial.map((isPartial) =>
        isPartial ? withAlpha(segment.color, 0.92) : 'transparent',
      ),
      borderWidth: chartData.partial.map((isPartial) => (isPartial ? 1.25 : 0)),
      borderRadius: 2,
      borderSkipped: false,
      maxBarThickness: granularity === 'week' ? 18 : 26,
    }))

    return {
      labels,
      datasets: [lineDataset, ...barDatasets],
    }
  }, [cacheHitLabel, chartData.cacheHitRates, chartData.partial, chartData.starts, granularity, visibleSegments])

  const options = useMemo<ChartOptions<'bar' | 'line'>>(() => ({
    responsive: true,
    maintainAspectRatio: false,
    interaction: {
      mode: 'index',
      intersect: false,
    },
    layout: {
      padding: { top: 6, right: 4, bottom: 0, left: 0 },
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
        type: 'linear',
        position: 'left',
        stacked: true,
        min: 0,
        max: 100,
        border: { display: false },
        grid: {
          color: theme.lineSubtle,
        },
        ticks: {
          color: theme.subtle,
          font: { family: theme.fontFamily, size: 11 },
          stepSize: 25,
          callback(tickValue) {
            const numeric = typeof tickValue === 'number' ? tickValue : Number(tickValue)
            return Number.isFinite(numeric) ? `${Math.round(numeric)}%` : ''
          },
        },
      },
      y1: {
        type: 'linear',
        position: 'right',
        stacked: false,
        min: 0,
        max: 100,
        border: { display: false },
        grid: {
          drawOnChartArea: false,
        },
        ticks: {
          color: theme.muted,
          font: { family: theme.fontFamily, size: 11 },
          stepSize: 25,
          callback(tickValue) {
            const numeric = typeof tickValue === 'number' ? tickValue : Number(tickValue)
            return Number.isFinite(numeric) ? `${Math.round(numeric)}%` : ''
          },
        },
      },
    },
    plugins: {
      legend: {
        display: false,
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
        filter(item: TooltipItem<'bar' | 'line'>) {
          const val = item.parsed.y
          if (val === null || !Number.isFinite(val)) return false
          // 缓存命中率折线在输入大于 0 时允许展示 0.0%；堆叠柱分段按原始计数过滤，避免极小占比被舍入丢弃。
          if (item.datasetIndex === 0) return true
          const rawCount = getSegmentRawCount(item, visibleSegments)
          return rawCount !== null ? rawCount > 0n : val > 0
        },
        itemSort(a: TooltipItem<'bar' | 'line'>, b: TooltipItem<'bar' | 'line'>) {
          if (a.datasetIndex === 0 && b.datasetIndex !== 0) return 1
          if (b.datasetIndex === 0 && a.datasetIndex !== 0) return -1
          const rawA = getSegmentRawCount(a, visibleSegments)
          const rawB = getSegmentRawCount(b, visibleSegments)
          if (rawA !== null && rawB !== null && rawA !== rawB) {
            return rawB > rawA ? 1 : -1
          }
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
            const val = item.parsed.y
            if (item.datasetIndex === 0) {
              const pctText = val !== null && Number.isFinite(val) ? `${val.toFixed(1)}%` : '—'
              return ` ${cacheHitLabel}: ${pctText}`
            }
            const segment = visibleSegments[item.datasetIndex - 1]
            const raw = segment?.rawValues[item.dataIndex] ?? null
            const rawCount = parseBigInt(raw)
            const pctText = formatSegmentPercent(val, rawCount)
            return raw !== null
              ? ` ${segment.label}: ${pctText} (${formatCount(raw)})`
              : ` ${segment?.label ?? item.dataset.label}: ${pctText}`
          },
          footer(items) {
            const idx = items[0]?.dataIndex
            if (idx === undefined) return ''
            const rawTotal = chartData.bucketTotalsRaw[idx] ?? null
            if (rawTotal === null) return ''
            return `${totalLabel}: ${formatCount(rawTotal)}`
          },
        },
      },
    },
  }), [cacheHitLabel, chartData.bucketTotalsRaw, chartData.partial, chartData.starts, granularity, inProgressLabel, theme, totalLabel, visibleSegments])

  return (
    <div className="insights-bar-wrap">
      <div className="insights-chart-canvas insights-chart-canvas--bar insights-chart-canvas--composition">
        <InsightsCombo
          data={data}
          options={options}
          animationKey={animationKey}
          visualKey={visualKey}
          aria-label={ariaLabel}
        />
      </div>
      <ul className="insights-composition-legend" aria-label={legendAriaLabel}>
        {visibleSegments.map((segment) => (
          <li key={segment.key} className="insights-composition-legend-item">
            <span
              className="insights-color-dot"
              style={{ backgroundColor: segment.color }}
              aria-hidden="true"
            />
            <span>{segment.label}</span>
          </li>
        ))}
        <li className="insights-composition-legend-item insights-composition-legend-item--line">
          <span
            className="insights-line-swatch"
            style={{ backgroundColor: CACHE_HIT_LINE_COLOR }}
            aria-hidden="true"
          />
          <span>{cacheHitLabel}</span>
        </li>
      </ul>
    </div>
  )
}
