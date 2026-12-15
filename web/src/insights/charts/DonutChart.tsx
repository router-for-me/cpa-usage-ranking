import { useMemo } from 'react'
import type { ChartData, ChartOptions } from 'chart.js'
import type { InsightsRankBy } from '../api'
import { formatSharePercent, type ShareSlice } from '../derive'
import { withAlpha } from '../palette'
import { InsightsDoughnut } from './lifecycle'
import { formatMetricValue, readChartTheme } from './theme'

export interface DonutChartProps {
  slices: readonly ShareSlice[]
  rankBy: InsightsRankBy
  centerLabel: string
  centerValue: string
  animationKey: string
  visualKey: string
  ariaLabel: string
}

export function DonutChart({
  slices,
  rankBy,
  centerLabel,
  centerValue,
  animationKey,
  visualKey,
  ariaLabel,
}: DonutChartProps) {
  const theme = useMemo(() => readChartTheme(), [])

  const data = useMemo<ChartData<'doughnut', number[]>>(() => ({
    labels: slices.map((slice) => slice.label),
    datasets: [
      {
        data: slices.map((slice) => slice.numericValue),
        backgroundColor: slices.map((slice) => withAlpha(slice.color, 0.9)),
        hoverBackgroundColor: slices.map((slice) => slice.color),
        borderColor: theme.surfaceRaised,
        borderWidth: 2,
        hoverOffset: 4,
      },
    ],
  }), [slices, theme.surfaceRaised])

  const options = useMemo<ChartOptions<'doughnut'>>(() => ({
    responsive: true,
    maintainAspectRatio: false,
    cutout: '68%',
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
        titleFont: { family: theme.fontFamily, size: 12, weight: 700 },
        bodyFont: { family: theme.fontFamily, size: 12 },
        callbacks: {
          label(item) {
            const slice = slices[item.dataIndex]
            if (!slice) return ''
            const value = `${formatMetricValue(slice.rawValue, rankBy)} (${formatSharePercent(slice.sharePercent)})`
            // 提示框标题已有模型名，金额单独占一行，避免在窄画布上截断。
            return rankBy === 'cost' ? ` ${value}` : ` ${slice.label}: ${value}`
          },
        },
      },
    },
  }), [rankBy, slices, theme])

  return (
    <div className="insights-donut-stage" data-metric={rankBy}>
      <div className="insights-chart-canvas insights-chart-canvas--donut">
        <InsightsDoughnut
          data={data}
          options={options}
          animationKey={animationKey}
          visualKey={visualKey}
          aria-label={ariaLabel}
        />
      </div>
      <div className="insights-donut-center" aria-hidden="true">
        <span className="insights-donut-center-label">{centerLabel}</span>
        <strong className="insights-donut-center-value">{centerValue}</strong>
      </div>
    </div>
  )
}
