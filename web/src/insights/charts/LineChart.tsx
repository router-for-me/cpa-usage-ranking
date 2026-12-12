import { useMemo } from 'react'
import type { ChartData, ChartOptions } from 'chart.js'
import { withAlpha } from '../palette'
import { InsightsLine } from './lifecycle'

export interface SparklineProps {
  labels: readonly string[]
  values: readonly (number | null)[]
  color: string
  animationKey: string
  ariaLabel: string
}

export function Sparkline({
  labels,
  values,
  color,
  animationKey,
  ariaLabel,
}: SparklineProps) {
  const data = useMemo<ChartData<'line', (number | null)[]>>(() => ({
    labels: [...labels],
    datasets: [
      {
        data: [...values],
        borderColor: color,
        backgroundColor: withAlpha(color, 0.14),
        borderWidth: 2,
        fill: 'origin',
        tension: 0.32,
        pointRadius: 0,
        pointHoverRadius: 0,
        spanGaps: false,
      },
    ],
  }), [color, labels, values])

  const options = useMemo<ChartOptions<'line'>>(() => ({
    responsive: true,
    maintainAspectRatio: false,
    events: [],
    layout: {
      padding: { top: 3, right: 2, bottom: 2, left: 2 },
    },
    scales: {
      x: {
        type: 'category',
        display: false,
      },
      y: {
        type: 'linear',
        display: false,
        beginAtZero: false,
      },
    },
    plugins: {
      legend: { display: false },
      tooltip: { enabled: false },
    },
  }), [])

  return (
    <div className="insights-sparkline-wrap" aria-hidden="true">
      <InsightsLine
        data={data}
        options={options}
        animationKey={animationKey}
        aria-label={ariaLabel}
      />
    </div>
  )
}
