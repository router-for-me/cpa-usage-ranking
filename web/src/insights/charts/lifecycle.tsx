import './registry'
import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import {
  Bar as NativeBar,
  Doughnut as NativeDoughnut,
  Line as NativeLine,
  type ChartProps,
} from 'react-chartjs-2'
import type { Chart, ChartOptions, ChartType, Plugin, UpdateMode } from 'chart.js'
import {
  destroyExternalTooltip,
  dismissExternalTooltip,
  insightsExternalTooltip,
  invalidateTooltipCanvasRect,
} from './externalTooltip'
import { CHART_ANIMATION_MS, useReducedMotion } from './theme'

export interface LifecycleChartMeta {
  /** 仅在查询参数或底层数据快照切换时变化，触发一次入场动画。 */
  animationKey: string
  /** 纯视觉画法变化（数值/百分比、线性/对数、语言），不触发入场动画。 */
  visualKey?: string
}

type ChartInstanceRef<T extends ChartType> =
  | RefObject<Chart<T> | null | undefined>
  | ((instance: Chart<T> | null | undefined) => void)

type InsightsChartProps<T extends ChartType> = Omit<ChartProps<T>, 'type'> & LifecycleChartMeta & {
  chartRef?: ChartInstanceRef<T>
}

function useLifecycleProps<T extends ChartType>(
  chartType: T,
  animationKey: string,
  visualKey: string,
  options: ChartOptions<T> | undefined,
  plugins: Plugin<T>[] | undefined,
) {
  const reducedMotion = useReducedMotion()
  const existingTooltip = options?.plugins?.tooltip
  const shouldAttachExternalTooltip = existingTooltip !== undefined
    && existingTooltip.enabled !== false
    && !existingTooltip.external
  // 柱状图与折线图的悬停视觉由 GPU 合成层光带/准星和 HTML 浮层接管，跳过整张 Canvas 重绘。
  const zeroRedrawHover = shouldAttachExternalTooltip
    && (chartType === 'bar' || chartType === 'line')
    && !options?.onHover
    && !options?.onClick

  // 用派生状态区分「数据/查询切换」与「纯视觉模式切换」，避免在 render 阶段读写 ref。
  const [phase, setPhase] = useState<{
    animationKey: string
    visualKey: string
    mode: UpdateMode | undefined
  }>({
    animationKey,
    visualKey,
    mode: reducedMotion ? 'none' : undefined,
  })

  if (phase.animationKey !== animationKey) {
    setPhase({
      animationKey,
      visualKey,
      mode: reducedMotion ? 'none' : undefined,
    })
  } else if (phase.visualKey !== visualKey) {
    setPhase({
      animationKey,
      visualKey,
      mode: 'none',
    })
  }

  const updateMode: UpdateMode | undefined = reducedMotion ? 'none' : phase.mode

  const liveScopeRef = useRef({ animationKey, reducedMotion, zeroRedrawHover })
  useLayoutEffect(() => {
    liveScopeRef.current = { animationKey, reducedMotion, zeroRedrawHover }
  }, [animationKey, reducedMotion, zeroRedrawHover])

  const lastPlayedRef = useRef<{ chart: Chart<T>; key: string } | null>(null)

  const lifecyclePlugin = useMemo<Plugin<T>>(() => ({
    id: 'insightsChartLifecycle',
    beforeDatasetsUpdate(chart, args) {
      invalidateTooltipCanvasRect(chart)
      if (args.mode !== 'resize') {
        dismissExternalTooltip(chart)
      }
      const { animationKey: currentKey, reducedMotion: isReduced } = liveScopeRef.current
      if (isReduced || args.mode === 'none' || args.mode === 'resize') {
        // 写入无动画坐标前先终止仍在运行的入场动画，避免后续动画帧覆盖新柱高。
        chart.stop()
        lastPlayedRef.current = { chart, key: currentKey }
        return
      }
      const prev = lastPlayedRef.current
      if (prev && prev.chart === chart && prev.key === currentKey) {
        return
      }
      lastPlayedRef.current = { chart, key: currentKey }
      // 仅在切换数据/查询时重播一次入场动画；resize 与图例显隐不重置。
      if (prev && prev.chart === chart) {
        chart.stop()
        chart.reset()
      }
    },
    afterEvent(_chart, args) {
      // 在内置 tooltip 插件更新外置浮层之后取消画布重绘标记，避免每切一列重绘整张高分 Canvas。
      if (liveScopeRef.current.zeroRedrawHover && args.changed) {
        args.changed = false
      }
    },
    resize(chart) {
      invalidateTooltipCanvasRect(chart)
      dismissExternalTooltip(chart)
    },
    beforeDestroy(chart) {
      destroyExternalTooltip(chart)
    },
  }), [])

  const mergedOptions = useMemo<ChartOptions<T>>(() => {
    const baseAnimation = typeof options?.animation === 'object' ? options.animation : {}
    const existingTransitions = options?.transitions ?? {}
    const existingPlugins = options?.plugins
    const mergedPlugins = shouldAttachExternalTooltip
      ? {
        ...existingPlugins,
        tooltip: {
          ...existingTooltip,
          // 用 GPU 合成层 HTML 浮层接管渲染，彻底消除悬停期间每帧整张 Canvas 重绘与卡顿。
          enabled: false,
          external: insightsExternalTooltip,
        },
      }
      : existingPlugins
    return {
      ...options,
      ...(mergedPlugins !== undefined ? { plugins: mergedPlugins } : {}),
      ...(zeroRedrawHover
        ? {
          hover: {
            ...options?.hover,
            mode: null as unknown as undefined,
          },
        }
        : {}),
      // Chart.js 销毁图表时不会取消延迟的 resize 更新，默认同步执行以免关窗后访问已释放的画布。
      resizeDelay: options?.resizeDelay ?? 0,
      animation: reducedMotion
        ? false
        : {
          ...baseAnimation,
          duration: CHART_ANIMATION_MS,
          easing: 'easeOutQuart',
        },
      transitions: {
        ...existingTransitions,
        resize: { animation: { duration: 0 } },
        active: { animation: { duration: 0 } },
        show: { animations: { x: { duration: 0 }, y: { duration: 0 } } },
        hide: { animations: { x: { duration: 0 }, y: { duration: 0 } } },
      },
    } as unknown as ChartOptions<T>
  }, [existingTooltip, options, reducedMotion, shouldAttachExternalTooltip, zeroRedrawHover])

  const mergedPlugins = useMemo<Plugin<T>[]>(
    () => [...(plugins ?? []), lifecyclePlugin],
    [plugins, lifecyclePlugin],
  )

  return { options: mergedOptions, plugins: mergedPlugins, updateMode }
}

export function InsightsBar({ animationKey, visualKey = '', options, plugins, chartRef, ...rest }: InsightsChartProps<'bar'>) {
  const lifecycle = useLifecycleProps<'bar'>('bar', animationKey, visualKey, options, plugins)
  return <NativeBar ref={chartRef} {...rest} {...lifecycle} />
}

export function InsightsLine({ animationKey, visualKey = '', options, plugins, chartRef, ...rest }: InsightsChartProps<'line'>) {
  const lifecycle = useLifecycleProps<'line'>('line', animationKey, visualKey, options, plugins)
  return <NativeLine ref={chartRef} {...rest} {...lifecycle} />
}

export function InsightsDoughnut({ animationKey, visualKey = '', options, plugins, chartRef, ...rest }: InsightsChartProps<'doughnut'>) {
  const lifecycle = useLifecycleProps<'doughnut'>('doughnut', animationKey, visualKey, options, plugins)
  return <NativeDoughnut ref={chartRef} {...rest} {...lifecycle} />
}
