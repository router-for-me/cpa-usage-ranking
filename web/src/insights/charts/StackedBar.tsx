import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Chart, ChartData, ChartOptions, TooltipItem } from 'chart.js'
import { parseCurrencyCents } from '../../formatMetrics'
import { useI18n } from '../../i18n'
import type { InsightsGranularity, InsightsRankBy } from '../api'
import {
  formatCentsToDecimal,
  formatSharePercent,
  parseBigInt,
  type ScaleMode,
  type TopModelsChartData,
  type ValueMode,
} from '../derive'
import { withAlpha } from '../palette'
import { VendorLogo } from '../VendorLogo'
import { classifyModelVendor, formatVendorLabel } from '../vendors'
import { InsightsBar } from './lifecycle'
import {
  computeLogAxisMin,
  computeTickStep,
  formatAxisNumber,
  formatBucketTitle,
  formatMetricValue,
  formatShortBucketLabel,
  readChartTheme,
} from './theme'

function isSeriesVisible(
  dsIdx: number,
  seriesKey: string,
  hiddenKeys: ReadonlySet<string>,
  chart: Pick<Chart, 'isDatasetVisible'> | null | undefined,
): boolean {
  if (hiddenKeys.has(seriesKey)) return false
  if (chart && typeof chart.isDatasetVisible === 'function') {
    return chart.isDatasetVisible(dsIdx)
  }
  return true
}

function computeVisibleRawTotal(
  items: readonly TooltipItem<'bar'>[],
  chartData: TopModelsChartData,
  bucketIdx: number,
  rankBy: InsightsRankBy,
  hiddenKeys: ReadonlySet<string>,
  fallbackChart: Pick<Chart, 'isDatasetVisible'> | null | undefined,
): string | null {
  const chart = items[0]?.chart ?? fallbackChart
  const visibleIndices: number[] = []
  for (let dsIdx = 0; dsIdx < chartData.series.length; dsIdx++) {
    if (isSeriesVisible(dsIdx, chartData.series[dsIdx].key, hiddenKeys, chart)) {
      visibleIndices.push(dsIdx)
    }
  }
  const allVisible = visibleIndices.length === chartData.series.length
  // 所有序列均可见时沿用接口原值（保留花费舍入前的整桶原值）；隐藏任意模型后按可见序列原始值求和。
  const apiTotal = chartData.bucketTotalsRaw[bucketIdx] ?? null
  if (allVisible && apiTotal !== null) {
    return apiTotal
  }
  if (rankBy === 'cost') {
    let totalCents = 0n
    let hasAny = false
    for (const dsIdx of visibleIndices) {
      const raw = chartData.series[dsIdx]?.rawValues[bucketIdx] ?? null
      const cents = parseCurrencyCents(raw)
      if (cents !== null) {
        totalCents += cents
        hasAny = true
      }
    }
    return hasAny ? formatCentsToDecimal(totalCents) : null
  }
  let totalCount = 0n
  let hasAny = false
  for (const dsIdx of visibleIndices) {
    const raw = chartData.series[dsIdx]?.rawValues[bucketIdx] ?? null
    const count = parseBigInt(raw)
    if (count !== null) {
      totalCount += count
      hasAny = true
    }
  }
  return hasAny ? totalCount.toString() : null
}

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
  legendAriaLabel: string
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
  legendAriaLabel,
}: StackedBarProps) {
  const { locale } = useI18n()
  const theme = useMemo(() => readChartTheme(), [])
  const isPercent = valueMode === 'percent'
  const isLog = scaleMode === 'log'
  const chartRef = useRef<Chart<'bar'> | null | undefined>(null)

  const [hiddenState, setHiddenState] = useState<{ scope: string; keys: string[] }>({
    scope: animationKey,
    keys: [],
  })
  if (hiddenState.scope !== animationKey && hiddenState.keys.length > 0) {
    // 切换查询或快照时立刻清空隐藏记录，避免往返切回同一缓存快照时旧隐藏状态复现。
    setHiddenState({ scope: animationKey, keys: [] })
  }
  const hiddenKeys = useMemo(
    () => new Set(hiddenState.scope === animationKey ? hiddenState.keys : []),
    [animationKey, hiddenState],
  )
  const hiddenKeysRef = useRef<ReadonlySet<string>>(hiddenKeys)

  const prevAnimationKeyRef = useRef(animationKey)
  useLayoutEffect(() => {
    hiddenKeysRef.current = hiddenKeys
    if (prevAnimationKeyRef.current === animationKey) return
    prevAnimationKeyRef.current = animationKey
    const chart = chartRef.current
    if (!chart) return
    // 查询参数或快照切换后恢复所有数据集可见，防止旧索引隐藏状态串到新模型。
    for (let i = 0; i < chart.data.datasets.length; i++) {
      chart.setDatasetVisibility(i, true)
    }
  }, [animationKey, hiddenKeys])

  useEffect(() => {
    const chart = chartRef.current
    if (!chart || typeof chart.isDatasetVisible !== 'function') return
    let changed = false
    for (let i = 0; i < chartData.series.length; i++) {
      const shouldBeVisible = !hiddenKeys.has(chartData.series[i].key)
      if (chart.isDatasetVisible(i) !== shouldBeVisible) {
        chart.setDatasetVisibility(i, shouldBeVisible)
        changed = true
      }
    }
    if (changed) {
      chart.update('none')
    }
  }, [chartData.series, hiddenKeys])

  function toggleSeries(index: number, key: string) {
    const isCurrentlyHidden = hiddenKeysRef.current.has(key)
    const nextVisible = isCurrentlyHidden
    const nextHidden = new Set(hiddenKeysRef.current)
    if (isCurrentlyHidden) {
      nextHidden.delete(key)
    } else {
      nextHidden.add(key)
    }
    hiddenKeysRef.current = nextHidden
    setHiddenState((prev) => {
      const currentKeys = prev.scope === animationKey ? prev.keys : []
      const nextKeys = currentKeys.includes(key)
        ? currentKeys.filter((item) => item !== key)
        : [...currentKeys, key]
      return { scope: animationKey, keys: nextKeys }
    })
    const chart = chartRef.current
    if (chart) {
      chart.setDatasetVisibility(index, nextVisible)
      chart.update('none')
    }
  }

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
      y: isLog
        ? {
          type: 'logarithmic' as const,
          stacked: true,
          beginAtZero: false,
          min: logMin,
          max: isPercent ? 100 : undefined,
          border: { display: false },
          grid: {
            color(ctx) {
              if (ctx.tick && !ctx.tick.major) return 'transparent'
              return theme.lineSubtle
            },
          },
          ticks: {
            color: theme.subtle,
            font: { family: theme.fontFamily, size: 11 },
            maxTicksLimit: 6,
            callback(tickValue) {
              const numeric = typeof tickValue === 'number' ? tickValue : Number(tickValue)
              // 对数坐标仅标注 10 的整数次幂刻度，保持纵轴清爽。
              const exp = Math.log10(numeric)
              if (!Number.isFinite(exp) || Math.abs(exp - Math.round(exp)) > 1e-4) {
                return null
              }
              return formatAxisNumber(numeric, rankBy, isPercent)
            },
          },
        }
        : {
          type: 'linear' as const,
          stacked: true,
          beginAtZero: true,
          min: 0,
          max: isPercent ? 100 : undefined,
          border: { display: false },
          grid: {
            color: theme.lineSubtle,
          },
          ticks: {
            color: theme.subtle,
            font: { family: theme.fontFamily, size: 11 },
            maxTicksLimit: 6,
            precision: !isPercent && rankBy !== 'cost' ? 0 : undefined,
            callback(tickValue, _index, ticks) {
              const numeric = typeof tickValue === 'number' ? tickValue : Number(tickValue)
              if (!isPercent && rankBy !== 'cost' && Math.abs(numeric - Math.round(numeric)) > 1e-6) {
                return null
              }
              const step = computeTickStep(ticks)
              return formatAxisNumber(numeric, rankBy, isPercent, step)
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
        filter(item: TooltipItem<'bar'>) {
          const val = item.parsed.y
          return val !== null && Number.isFinite(val) && val > 0
        },
        itemSort(a: TooltipItem<'bar'>, b: TooltipItem<'bar'>) {
          const aOther = chartData.series[a.datasetIndex].isOther
          const bOther = chartData.series[b.datasetIndex].isOther
          if (aOther !== bOther) return aOther ? 1 : -1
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
            const value = formatMetricValue(raw, rankBy)
            const detail = isPercent
              ? `${formatSharePercent(yVal)}${raw === null ? '' : ` (${value})`}`
              : value
            const line = ` ${item.dataset.label}: ${detail}`
            if (rankBy === 'cost') {
              // Chart.js 不会自动换行；扣除两侧内边距、色点和间距后，过长的金额另起一行。
              const { ctx, width } = item.chart
              ctx.save()
              ctx.font = `12px ${theme.fontFamily}`
              const lineWidth = ctx.measureText(line).width
              ctx.restore()
              if (lineWidth + 44 > width) return [` ${item.dataset.label}:`, ` ${detail}`]
            }
            return line
          },
          footer(items) {
            const idx = items[0]?.dataIndex
            if (idx === undefined) return ''
            const rawTotal = computeVisibleRawTotal(
              items,
              chartData,
              idx,
              rankBy,
              hiddenKeysRef.current,
              chartRef.current,
            )
            if (isPercent) {
              const visiblePct = items.reduce((acc, item) => acc + (item.parsed.y ?? 0), 0)
              const formattedTotal = formatMetricValue(rawTotal, rankBy)
              return `${totalLabel}: ${formatSharePercent(visiblePct)} (${formattedTotal})`
            }
            return `${totalLabel}: ${formatMetricValue(rawTotal, rankBy)}`
          },
        },
      },
    },
  }), [chartData, granularity, inProgressLabel, isLog, isPercent, logMin, rankBy, theme, totalLabel])

  return (
    <div className="insights-bar-wrap">
      <div className="insights-chart-canvas insights-chart-canvas--bar">
        <InsightsBar
          chartRef={chartRef}
          data={data}
          options={options}
          animationKey={animationKey}
          visualKey={visualKey}
          aria-label={ariaLabel}
        />
      </div>
      {chartData.series.length > 0 && (
        <div className="insights-bar-legend" role="group" aria-label={legendAriaLabel}>
          {chartData.series.map((seriesItem, index) => {
            const visible = !hiddenKeys.has(seriesItem.key)
            const vendor = seriesItem.isOther ? null : classifyModelVendor(seriesItem.key)
            const vendorLabel = vendor ? formatVendorLabel(vendor, locale) : undefined
            return (
              <button
                key={seriesItem.key}
                type="button"
                className={`insights-bar-legend-btn${visible ? '' : ' is-hidden'}`}
                aria-pressed={visible}
                aria-description={vendorLabel}
                title={vendorLabel ? `${seriesItem.label} · ${vendorLabel}` : seriesItem.label}
                onClick={() => toggleSeries(index, seriesItem.key)}
              >
                <span
                  className="insights-color-dot"
                  style={{ backgroundColor: seriesItem.color }}
                  aria-hidden="true"
                />
                {vendor && <VendorLogo vendor={vendor} />}
                <span className="insights-bar-legend-label">{seriesItem.label}</span>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
