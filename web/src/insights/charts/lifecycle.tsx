import './registry'
import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import {
  Bar as NativeBar,
  Chart as NativeChart,
  Doughnut as NativeDoughnut,
  Line as NativeLine,
  type ChartProps,
} from 'react-chartjs-2'
import type { Chart, ChartOptions, ChartType, Plugin, UpdateMode } from 'chart.js'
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
  animationKey: string,
  visualKey: string,
  options: ChartOptions<T> | undefined,
  plugins: Plugin<T>[] | undefined,
) {
  const reducedMotion = useReducedMotion()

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

  const liveScopeRef = useRef({ animationKey, reducedMotion })
  useLayoutEffect(() => {
    liveScopeRef.current = { animationKey, reducedMotion }
  }, [animationKey, reducedMotion])

  const lastPlayedRef = useRef<{ chart: Chart<T>; key: string } | null>(null)

  const lifecyclePlugin = useMemo<Plugin<T>>(() => ({
    id: 'insightsChartLifecycle',
    beforeDatasetsUpdate(chart, args) {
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
  }), [])

  const mergedOptions = useMemo<ChartOptions<T>>(() => {
    const baseAnimation = typeof options?.animation === 'object' ? options.animation : {}
    const existingTransitions = options?.transitions ?? {}
    return {
      ...options,
      resizeDelay: options?.resizeDelay ?? 40,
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
    } as ChartOptions<T>
  }, [options, reducedMotion])

  const mergedPlugins = useMemo<Plugin<T>[]>(
    () => [...(plugins ?? []), lifecyclePlugin],
    [plugins, lifecyclePlugin],
  )

  return { options: mergedOptions, plugins: mergedPlugins, updateMode }
}

export function InsightsBar({ animationKey, visualKey = '', options, plugins, chartRef, ...rest }: InsightsChartProps<'bar'>) {
  const lifecycle = useLifecycleProps<'bar'>(animationKey, visualKey, options, plugins)
  return <NativeBar ref={chartRef} {...rest} {...lifecycle} />
}

export function InsightsLine({ animationKey, visualKey = '', options, plugins, chartRef, ...rest }: InsightsChartProps<'line'>) {
  const lifecycle = useLifecycleProps<'line'>(animationKey, visualKey, options, plugins)
  return <NativeLine ref={chartRef} {...rest} {...lifecycle} />
}

export function InsightsDoughnut({ animationKey, visualKey = '', options, plugins, chartRef, ...rest }: InsightsChartProps<'doughnut'>) {
  const lifecycle = useLifecycleProps<'doughnut'>(animationKey, visualKey, options, plugins)
  return <NativeDoughnut ref={chartRef} {...rest} {...lifecycle} />
}

export function InsightsCombo({
  animationKey,
  visualKey = '',
  options,
  plugins,
  chartRef,
  ...rest
}: InsightsChartProps<'bar' | 'line'>) {
  const lifecycle = useLifecycleProps<'bar' | 'line'>(animationKey, visualKey, options, plugins)
  return <NativeChart type="bar" ref={chartRef} {...rest} {...lifecycle} />
}
