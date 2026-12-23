import { useMemo } from 'react'
import type { ChartData, ChartOptions } from 'chart.js'
import { formatCount } from '../../formatMetrics'
import type { InsightsGranularity } from '../api'
import {
  formatDurationMs,
  type ModelDetailLatencySeries,
  type ModelDetailSuccessRateSeries,
  type ModelDetailTokensSeries,
} from '../derive'
import { withAlpha } from '../palette'
import { InsightsBar, InsightsLine } from './lifecycle'
import {
  computeTickStep,
  formatAxisNumber,
  formatBucketTooltipTitle,
  formatShortBucketLabel,
  useChartTheme,
} from './theme'

const TOKENS_BAR_COLOR = '#7c3aed'
const TTFT_LINE_COLOR = '#3b82f6'
const LATENCY_LINE_COLOR = '#f05228'
const SUCCESS_LINE_COLOR = '#10b981'

export interface ModelTokensBarChartProps {
  series: ModelDetailTokensSeries
  granularity: InsightsGranularity
  animationKey: string
  visualKey: string
  metricLabel: string
  inProgressLabel: string
  ariaLabel: string
}

export function ModelTokensBarChart({
  series,
  granularity,
  animationKey,
  visualKey,
  metricLabel,
  inProgressLabel,
  ariaLabel,
}: ModelTokensBarChartProps) {
  const { theme, resolvedTheme } = useChartTheme()

  const data = useMemo<ChartData<'bar', (number | null)[]>>(() => ({
    labels: series.starts.map((start, idx) => {
      const short = formatShortBucketLabel(start, granularity)
      return series.partial[idx] ? `${short}*` : short
    }),
    datasets: [
      {
        label: metricLabel,
        data: series.values,
        backgroundColor: series.partial.map((isPartial) =>
          withAlpha(TOKENS_BAR_COLOR, isPartial ? 0.42 : 0.88),
        ),
        hoverBackgroundColor: series.partial.map((isPartial) =>
          withAlpha(TOKENS_BAR_COLOR, isPartial ? 0.62 : 1),
        ),
        borderColor: series.partial.map((isPartial) =>
          isPartial ? withAlpha(TOKENS_BAR_COLOR, 0.92) : 'transparent',
        ),
        borderWidth: series.partial.map((isPartial) => (isPartial ? 1.25 : 0)),
        borderRadius: 3,
        borderSkipped: false,
        maxBarThickness: granularity === 'week' ? 16 : 22,
      },
    ],
  }), [granularity, metricLabel, series.partial, series.starts, series.values])

  const options = useMemo<ChartOptions<'bar'>>(() => ({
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
          font: { family: theme.fontFamily, size: 10.5 },
          autoSkip: true,
          autoSkipPadding: 14,
          maxTicksLimit: granularity === 'week' ? 8 : 6,
          maxRotation: 0,
        },
      },
      y: {
        type: 'linear',
        beginAtZero: true,
        min: 0,
        border: { display: false },
        grid: { color: theme.lineSubtle },
        ticks: {
          color: theme.subtle,
          font: { family: theme.fontFamily, size: 10.5 },
          maxTicksLimit: 5,
          precision: 0,
          callback(tickValue, _index, ticks) {
            const numeric = typeof tickValue === 'number' ? tickValue : Number(tickValue)
            if (Math.abs(numeric - Math.round(numeric)) > 1e-6) return null
            return formatAxisNumber(numeric, 'tokens', false, computeTickStep(ticks))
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
            const start = series.starts[idx]
            if (!start) return ''
            return formatBucketTooltipTitle(start, granularity, Boolean(series.partial[idx]), inProgressLabel)
          },
          label(item) {
            const raw = series.rawValues[item.dataIndex] ?? null
            return raw !== null ? ` ${metricLabel}: ${formatCount(raw)}` : ` ${metricLabel}: —`
          },
        },
      },
    },
  }), [granularity, inProgressLabel, metricLabel, series.partial, series.rawValues, series.starts, theme])

  return (
    <div className="insights-chart-canvas insights-chart-canvas--detail">
      <InsightsBar
        data={data}
        options={options}
        animationKey={animationKey}
        visualKey={`${visualKey}:${resolvedTheme}`}
        aria-label={ariaLabel}
      />
    </div>
  )
}

export interface ModelLatencyLineChartProps {
  series: ModelDetailLatencySeries
  granularity: InsightsGranularity
  animationKey: string
  visualKey: string
  ttftLabel: string
  latencyLabel: string
  inProgressLabel: string
  ariaLabel: string
  legendAriaLabel: string
}

export function ModelLatencyLineChart({
  series,
  granularity,
  animationKey,
  visualKey,
  ttftLabel,
  latencyLabel,
  inProgressLabel,
  ariaLabel,
  legendAriaLabel,
}: ModelLatencyLineChartProps) {
  const { theme, resolvedTheme } = useChartTheme()

  const data = useMemo<ChartData<'line', (number | null)[]>>(() => ({
    labels: series.starts.map((start, idx) => {
      const short = formatShortBucketLabel(start, granularity)
      return series.partial[idx] ? `${short}*` : short
    }),
    datasets: [
      {
        label: ttftLabel,
        data: series.ttftValues,
        borderColor: TTFT_LINE_COLOR,
        backgroundColor: TTFT_LINE_COLOR,
        borderWidth: 2,
        tension: 0.28,
        spanGaps: false,
        pointRadius: series.ttftValues.map((val, idx) => (val === null ? 0 : series.partial[idx] ? 3.5 : 2.2)),
        pointHoverRadius: 4.5,
        pointBackgroundColor: series.partial.map((isPartial) => (isPartial ? theme.surfaceRaised : TTFT_LINE_COLOR)),
        pointBorderColor: TTFT_LINE_COLOR,
        pointBorderWidth: series.partial.map((isPartial) => (isPartial ? 2 : 1.5)),
      },
      {
        label: latencyLabel,
        data: series.latencyValues,
        borderColor: LATENCY_LINE_COLOR,
        backgroundColor: LATENCY_LINE_COLOR,
        borderWidth: 2,
        tension: 0.28,
        spanGaps: false,
        pointRadius: series.latencyValues.map((val, idx) => (val === null ? 0 : series.partial[idx] ? 3.5 : 2.2)),
        pointHoverRadius: 4.5,
        pointBackgroundColor: series.partial.map((isPartial) => (isPartial ? theme.surfaceRaised : LATENCY_LINE_COLOR)),
        pointBorderColor: LATENCY_LINE_COLOR,
        pointBorderWidth: series.partial.map((isPartial) => (isPartial ? 2 : 1.5)),
      },
    ],
  }), [granularity, latencyLabel, series.latencyValues, series.partial, series.starts, series.ttftValues, theme.surfaceRaised, ttftLabel])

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
          font: { family: theme.fontFamily, size: 10.5 },
          autoSkip: true,
          autoSkipPadding: 14,
          maxTicksLimit: granularity === 'week' ? 8 : 6,
          maxRotation: 0,
        },
      },
      y: {
        type: 'linear',
        beginAtZero: true,
        min: 0,
        border: { display: false },
        grid: { color: theme.lineSubtle },
        ticks: {
          color: theme.subtle,
          font: { family: theme.fontFamily, size: 10.5 },
          maxTicksLimit: 5,
          callback(tickValue) {
            const numeric = typeof tickValue === 'number' ? tickValue : Number(tickValue)
            return Number.isFinite(numeric) ? formatDurationMs(numeric) : ''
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
            const start = series.starts[idx]
            if (!start) return ''
            return formatBucketTooltipTitle(start, granularity, Boolean(series.partial[idx]), inProgressLabel)
          },
          label(item) {
            const val = item.parsed.y
            return ` ${item.dataset.label}: ${formatDurationMs(val)}`
          },
        },
      },
    },
  }), [granularity, inProgressLabel, series.partial, series.starts, theme])

  return (
    <div className="insights-detail-chart-wrap">
      <div className="insights-chart-canvas insights-chart-canvas--detail">
        <InsightsLine
          data={data}
          options={options}
          animationKey={animationKey}
          visualKey={`${visualKey}:${resolvedTheme}`}
          aria-label={ariaLabel}
        />
      </div>
      <ul className="insights-composition-legend insights-detail-legend" aria-label={legendAriaLabel}>
        <li className="insights-composition-legend-item">
          <span className="insights-line-swatch" style={{ backgroundColor: TTFT_LINE_COLOR }} aria-hidden="true" />
          <span>{ttftLabel}</span>
        </li>
        <li className="insights-composition-legend-item">
          <span className="insights-line-swatch" style={{ backgroundColor: LATENCY_LINE_COLOR }} aria-hidden="true" />
          <span>{latencyLabel}</span>
        </li>
      </ul>
    </div>
  )
}

export interface ModelSuccessRateLineChartProps {
  series: ModelDetailSuccessRateSeries
  granularity: InsightsGranularity
  animationKey: string
  visualKey: string
  metricLabel: string
  inProgressLabel: string
  ariaLabel: string
}

export function ModelSuccessRateLineChart({
  series,
  granularity,
  animationKey,
  visualKey,
  metricLabel,
  inProgressLabel,
  ariaLabel,
}: ModelSuccessRateLineChartProps) {
  const { theme, resolvedTheme } = useChartTheme()

  const data = useMemo<ChartData<'line', (number | null)[]>>(() => ({
    labels: series.starts.map((start, idx) => {
      const short = formatShortBucketLabel(start, granularity)
      return series.partial[idx] ? `${short}*` : short
    }),
    datasets: [
      {
        label: metricLabel,
        data: series.values,
        borderColor: SUCCESS_LINE_COLOR,
        backgroundColor: withAlpha(SUCCESS_LINE_COLOR, 0.12),
        fill: 'origin',
        borderWidth: 2,
        tension: 0.28,
        spanGaps: false,
        pointRadius: series.values.map((val, idx) => (val === null ? 0 : series.partial[idx] ? 3.5 : 2.2)),
        pointHoverRadius: 4.5,
        pointBackgroundColor: series.partial.map((isPartial) => (isPartial ? theme.surfaceRaised : SUCCESS_LINE_COLOR)),
        pointBorderColor: SUCCESS_LINE_COLOR,
        pointBorderWidth: series.partial.map((isPartial) => (isPartial ? 2 : 1.5)),
      },
    ],
  }), [granularity, metricLabel, series.partial, series.starts, series.values, theme.surfaceRaised])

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
          font: { family: theme.fontFamily, size: 10.5 },
          autoSkip: true,
          autoSkipPadding: 14,
          maxTicksLimit: granularity === 'week' ? 8 : 6,
          maxRotation: 0,
        },
      },
      y: {
        type: 'linear',
        min: 0,
        max: 100,
        border: { display: false },
        grid: { color: theme.lineSubtle },
        ticks: {
          color: theme.subtle,
          font: { family: theme.fontFamily, size: 10.5 },
          stepSize: 25,
          callback(tickValue) {
            const numeric = typeof tickValue === 'number' ? tickValue : Number(tickValue)
            return Number.isFinite(numeric) ? `${Math.round(numeric)}%` : ''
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
            const start = series.starts[idx]
            if (!start) return ''
            return formatBucketTooltipTitle(start, granularity, Boolean(series.partial[idx]), inProgressLabel)
          },
          label(item) {
            const val = item.parsed.y
            const pctText = val !== null && Number.isFinite(val) ? `${val.toFixed(1)}%` : '—'
            const succ = series.successRaw[item.dataIndex] ?? null
            const req = series.requestRaw[item.dataIndex] ?? null
            if (succ !== null && req !== null) {
              return ` ${metricLabel}: ${pctText} (${formatCount(succ)} / ${formatCount(req)})`
            }
            return ` ${metricLabel}: ${pctText}`
          },
        },
      },
    },
  }), [granularity, inProgressLabel, metricLabel, series.partial, series.requestRaw, series.starts, series.successRaw, theme])

  return (
    <div className="insights-chart-canvas insights-chart-canvas--detail">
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
