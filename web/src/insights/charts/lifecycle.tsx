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

function needsContainerResizeSync<T extends ChartType>(chart: Chart<T>, container: HTMLElement): boolean {
  const rect = container.getBoundingClientRect()
  const style = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
    ? window.getComputedStyle(container)
    : null
  const padX = style
    ? (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0)
      + (parseFloat(style.borderLeftWidth) || 0) + (parseFloat(style.borderRightWidth) || 0)
    : 0
  const padY = style
    ? (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0)
      + (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.borderBottomWidth) || 0)
    : 0
  const targetWidth = Math.max(0, rect.width - padX)
  const targetHeight = Math.max(0, rect.height - padY)
  return Math.abs(targetWidth - chart.width) >= 0.5 || Math.abs(targetHeight - chart.height) >= 0.5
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
  const activeChartRef = useRef<Chart<T> | null>(null)
  const prevLayoutKeyRef = useRef(animationKey)
  const preSyncedSizeRef = useRef<{
    chart: Chart<T>
    key: string
    width: number
    height: number
    dpr: number
    animating: boolean
  } | null>(null)
  useLayoutEffect(() => {
    liveScopeRef.current = { animationKey, reducedMotion, zeroRedrawHover }
    const prevKey = prevLayoutKeyRef.current
    prevLayoutKeyRef.current = animationKey
    if (reducedMotion || prevKey === animationKey) return
    const chart = activeChartRef.current
    if (!chart || !chart.ctx || !chart.canvas) return
    if (typeof chart.stop !== 'function' || typeof chart.resize !== 'function') return
    const container = chart.canvas.parentElement
    if (!container || container.clientWidth <= 0 || container.clientHeight <= 0) return
    if (needsContainerResizeSync(chart, container)) {
      // 仅当容器尺寸确实变化时，在 react-chartjs-2 的 useEffect 启动入场动画前先同步新尺寸；
      // 未发生尺寸变化时不调用 chart.stop()，避免仅有 animationKey 变化而 data/options 稳定时误停动画。
      preSyncedSizeRef.current = null
      chart.stop()
      chart.resize()
    }
    // 无论本轮是否实际 resize，都记录当前逻辑尺寸，避免未变尺寸的小数像素容器
    // 在下一次入场动画期间被 ResizeObserver + Chart.js retinaScale 误判变化并掐断动画。
    preSyncedSizeRef.current = {
      chart,
      key: animationKey,
      width: chart.width,
      height: chart.height,
      dpr: chart.currentDevicePixelRatio,
      animating: false,
    }
  }, [animationKey, reducedMotion, zeroRedrawHover])

  const lastPlayedRef = useRef<{ chart: Chart<T>; key: string } | null>(null)

  const lifecyclePlugin = useMemo<Plugin<T>>(() => ({
    id: 'insightsChartLifecycle',
    afterInit(chart) {
      activeChartRef.current = chart
    },
    afterRender(chart) {
      // 入场动画完成（onAnimationsComplete -> afterRender）后立即解除同尺寸 resize 拦截，
      // 防止动画结束后再发生微小尺寸变化时 canvas 位图被 retinaScale 清空却未重绘；
      // 若此时记录尚未激活（animating === false），说明正由切换新 animationKey 时停止旧动画触发，予以保留。
      if (preSyncedSizeRef.current?.chart === chart && preSyncedSizeRef.current.animating) {
        preSyncedSizeRef.current = null
      }
    },
    beforeUpdate(chart, args) {
      if (args.mode !== 'resize') return
      const synced = preSyncedSizeRef.current
      if (
        synced
        && synced.animating
        && synced.chart === chart
        && synced.key === liveScopeRef.current.animationKey
        && synced.dpr === chart.currentDevicePixelRatio
        && Math.abs(chart.width - synced.width) < 1
        && Math.abs(chart.height - synced.height) < 1
      ) {
        // HTMLCanvasElement 宽高为整数，Chart.js retinaScale 在小数高度 × DPR（如 375.6 * 2 = 751.2）
        // 时会误判画布尺寸变化并再次派发 update('resize')；仅在入场动画运行期间跳过同尺寸重复缩放。
        // 因为 retinaScale 改写 canvas.width/height 会清空位图，调用方已在动画帧中，下一帧立即重绘。
        return false
      }
      if (synced?.chart === chart) {
        preSyncedSizeRef.current = null
      }
    },
    beforeDatasetsUpdate(chart, args) {
      activeChartRef.current = chart
      invalidateTooltipCanvasRect(chart)
      if (args.mode !== 'resize') {
        dismissExternalTooltip(chart)
      }
      const { animationKey: currentKey, reducedMotion: isReduced } = liveScopeRef.current
      if (isReduced || args.mode === 'none') {
        // 写入无动画坐标前先终止仍在运行的入场动画，避免后续动画帧覆盖新柱高。
        preSyncedSizeRef.current = null
        chart.stop()
        lastPlayedRef.current = { chart, key: currentKey }
        return
      }
      if (args.mode === 'resize') {
        // 容器缩放不重播入场动画，也不得把尚未播放的新 animationKey 提前标记为已播放。
        chart.stop()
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
      if (
        preSyncedSizeRef.current
        && preSyncedSizeRef.current.chart === chart
        && preSyncedSizeRef.current.key === currentKey
      ) {
        // 仅在真实入场动画即将启动后才开启同尺寸 resize 拦截；动画完成或终止时 afterRender 会立即清除。
        preSyncedSizeRef.current.animating = true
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
      if (activeChartRef.current === chart) {
        activeChartRef.current = null
      }
      if (preSyncedSizeRef.current?.chart === chart) {
        preSyncedSizeRef.current = null
      }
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
