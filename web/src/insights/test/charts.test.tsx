import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Chart as ChartJS, type BarElement, type ChartOptions, type Plugin, type TooltipItem } from 'chart.js'
import { useEffect, type Ref } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setThemePreference } from '../../theme'
import {
  computeTooltipPosition,
  destroyExternalTooltip,
  dismissAllExternalTooltips,
  insightsExternalTooltip,
  parseTooltipRow,
  type ExternalTooltipChart,
} from '../charts/externalTooltip'
import insightsCss from '../insights.css?raw'
import { ensureInsightsChartsRegistered } from '../charts/registry'
import {
  computeLogAxisMin,
  computeTickStep,
  formatAxisNumber,
  formatBucketTitle,
  formatBucketTooltipTitle,
  formatRatioAxisPercent,
} from '../charts/theme'
import type { ShareSlice, TokenProfileMetric, TopModelsChartData } from '../derive'

type MockChartInstance = {
  data: { datasets: unknown[] }
  hiddenFlags: boolean[]
  setDatasetVisibility: ReturnType<typeof vi.fn<(index: number, visible: boolean) => void>>
  isDatasetVisible: ReturnType<typeof vi.fn<(index: number) => boolean>>
  update: ReturnType<typeof vi.fn>
}

const captured = vi.hoisted(() => ({
  calls: [] as Array<{ options: Record<string, unknown>; updateMode: unknown; plugins: unknown[] }>,
  lineCalls: [] as Array<{ data: Record<string, unknown>; options: Record<string, unknown>; updateMode: unknown; ariaLabel?: string }>,
  doughnutCalls: [] as Array<{ data: Record<string, unknown>; options: Record<string, unknown>; updateMode: unknown; plugins: unknown[] }>,
  barChart: null as MockChartInstance | null,
}))

vi.mock('react-chartjs-2', () => ({
  Bar: (props: {
    ref?: Ref<unknown>
    data?: { datasets?: unknown[] }
    options?: Record<string, unknown>
    updateMode?: unknown
    plugins?: unknown[]
  }) => {
    const datasets = props.data?.datasets ?? []
    captured.calls.push({
      options: props.options ?? {},
      updateMode: props.updateMode,
      plugins: props.plugins ?? [],
    })
    useEffect(() => {
      const hiddenFlags: boolean[] = []
      const instance: MockChartInstance = {
        data: { datasets },
        hiddenFlags,
        setDatasetVisibility: vi.fn((index: number, visible: boolean) => {
          hiddenFlags[index] = !visible
        }),
        isDatasetVisible: vi.fn((index: number) => !hiddenFlags[index]),
        update: vi.fn(),
      }
      captured.barChart = instance
      if (typeof props.ref === 'function') {
        props.ref(instance)
      } else if (props.ref && 'current' in props.ref) {
        ;(props.ref as { current: unknown }).current = instance
      }
      return () => {
        if (typeof props.ref === 'function') {
          props.ref(null)
        } else if (props.ref && 'current' in props.ref) {
          ;(props.ref as { current: unknown }).current = null
        }
        captured.barChart = null
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [])
    if (captured.barChart) {
      captured.barChart.data.datasets = datasets
    }
    return <canvas data-testid="mock-bar" />
  },
  Line: (props: {
    data?: Record<string, unknown>
    options?: Record<string, unknown>
    updateMode?: unknown
    'aria-label'?: string
  }) => {
    captured.lineCalls.push({
      data: props.data ?? {},
      options: props.options ?? {},
      updateMode: props.updateMode,
      ariaLabel: props['aria-label'],
    })
    return <canvas data-testid="mock-line" aria-label={props['aria-label']} />
  },
  Doughnut: (props: {
    data?: Record<string, unknown>
    options?: Record<string, unknown>
    updateMode?: unknown
    plugins?: unknown[]
  }) => {
    captured.doughnutCalls.push({
      data: props.data ?? {},
      options: props.options ?? {},
      updateMode: props.updateMode,
      plugins: props.plugins ?? [],
    })
    return <canvas data-testid="mock-doughnut" />
  },
}))

import { DonutChart } from '../charts/DonutChart'
import { InsightsBar } from '../charts/lifecycle'
import { Sparkline } from '../charts/LineChart'
import {
  ModelLatencyLineChart,
  ModelSuccessRateLineChart,
  ModelTokensBarChart,
} from '../charts/ModelDetailCharts'
import { StackedBar } from '../charts/StackedBar'
import { TokenProfileChart } from '../charts/TokenProfileChart'

function createStubCanvas(): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  canvas.width = 400
  canvas.height = 240
  Object.defineProperty(canvas, 'clientWidth', { value: 400, configurable: true })
  Object.defineProperty(canvas, 'clientHeight', { value: 240, configurable: true })
  canvas.getBoundingClientRect = () => ({
    width: 400,
    height: 240,
    top: 0,
    left: 0,
    right: 400,
    bottom: 240,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  })
  const noop = () => {}
  const ctx = {
    canvas,
    save: noop,
    restore: noop,
    scale: noop,
    clearRect: noop,
    fillRect: noop,
    strokeRect: noop,
    beginPath: noop,
    closePath: noop,
    moveTo: noop,
    lineTo: noop,
    rect: noop,
    arc: noop,
    quadraticCurveTo: noop,
    bezierCurveTo: noop,
    fill: noop,
    stroke: noop,
    clip: noop,
    translate: noop,
    rotate: noop,
    setTransform: noop,
    resetTransform: noop,
    setLineDash: noop,
    getLineDash: () => [],
    measureText: (text: string) => ({ width: text.length * 7 }),
    fillText: noop,
    strokeText: noop,
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '11px sans-serif',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    globalAlpha: 1,
  }
  vi.spyOn(canvas, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D)
  return canvas
}

afterEach(() => {
  captured.calls.length = 0
  captured.lineCalls.length = 0
  captured.doughnutCalls.length = 0
  captured.barChart = null
  dismissAllExternalTooltips()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('insights chart registry, theme and lifecycle', () => {
  it('registers required controllers, elements, scales including logarithmic, and plugins', () => {
    ensureInsightsChartsRegistered()
    expect(ChartJS.registry.getController('bar')).toBeDefined()
    expect(ChartJS.registry.getController('line')).toBeDefined()
    expect(ChartJS.registry.getController('doughnut')).toBeDefined()
    expect(ChartJS.registry.getElement('bar')).toBeDefined()
    expect(ChartJS.registry.getElement('line')).toBeDefined()
    expect(ChartJS.registry.getElement('point')).toBeDefined()
    expect(ChartJS.registry.getElement('arc')).toBeDefined()
    expect(ChartJS.registry.getScale('category')).toBeDefined()
    expect(ChartJS.registry.getScale('linear')).toBeDefined()
    expect(ChartJS.registry.getScale('logarithmic')).toBeDefined()
    expect(ChartJS.registry.getPlugin('filler')).toBeDefined()
    expect(ChartJS.registry.getPlugin('tooltip')).toBeDefined()
    expect(ChartJS.registry.getPlugin('legend')).toBeDefined()
  })

  it('formats axis labels, UTC week ranges, and strictly lower log bounds', () => {
    expect(formatAxisNumber(1_500_000, 'tokens', false)).toBe('1.5M')
    expect(formatAxisNumber(999_999_999_999, 'tokens', false)).toBe('1000B')
    expect(formatAxisNumber(1_000_000_000_000, 'tokens', false)).toBe('1T')
    expect(formatAxisNumber(1_250_000_000_000, 'tokens', false, 250_000_000_000)).toBe('1.25T')
    expect(formatAxisNumber(2_400_000_000_000, 'requests', false)).toBe('2.4T')
    expect(formatAxisNumber(0.1, 'tokens', false)).toBe('0.1')
    expect(formatAxisNumber(250, 'cost', false)).toBe('$250')
    expect(formatAxisNumber(0.25, 'cost', false)).toBe('$0.25')
    expect(formatAxisNumber(1_000, 'cost', false)).toBe('$1,000')
    expect(formatAxisNumber(1_000_000, 'cost', false, 250_000)).toBe('$1,000,000')
    expect(formatAxisNumber(1_234_567.5, 'cost', false, 0.5)).toBe('$1,234,567.50')
    expect(formatAxisNumber(1_000_000_000_000, 'cost', false)).toBe('$1,000,000,000,000')
    expect(formatAxisNumber(0.001, 'cost', false)).toBe('$0.001')
    expect(formatAxisNumber(100, 'cost', true)).toBe('100%')
    expect(formatAxisNumber(0, 'tokens', true)).toBe('0%')
    expect(formatAxisNumber(100, 'tokens', true)).toBe('100%')
    expect(formatAxisNumber(50, 'tokens', true)).toBe('50%')
    expect(formatAxisNumber(10, 'tokens', true)).toBe('10%')
    expect(formatAxisNumber(2.5, 'tokens', true)).toBe('2.5%')
    expect(formatAxisNumber(1, 'tokens', true)).toBe('1%')
    expect(formatAxisNumber(0.5, 'tokens', true)).toBe('0.5%')
    expect(formatAxisNumber(0.05, 'tokens', true)).toBe('0.05%')
    expect(formatAxisNumber(0.01, 'tokens', true)).toBe('0.01%')
    expect(formatAxisNumber(0.001, 'tokens', true)).toBe('0.001%')
    expect(formatAxisNumber(0.0005, 'tokens', true)).toBe('0.0005%')
    expect(formatAxisNumber(0.0025, 'tokens', true)).toBe('0.0025%')
    expect(formatAxisNumber(0.00001, 'tokens', true)).toBe('0.00001%')
    expect(formatAxisNumber(1e-7, 'tokens', true)).toBe('0.0000001%')
    expect(formatBucketTitle('2026-12-01', 'day')).toBe('2026-12-01 UTC')
    expect(formatBucketTitle('2026-11-30', 'week')).toBe('2026-11-30 – 2026-12-06 UTC')
    expect(formatBucketTooltipTitle('2026-12-01', 'day', false, 'Today · In progress')).toBe('2026-12-01 UTC')
    expect(formatBucketTooltipTitle('2026-12-02', 'day', true, 'Today · In progress')).toEqual([
      '2026-12-02 UTC',
      'Today · In progress',
    ])
    expect(formatBucketTooltipTitle('2026-11-30', 'week', true, 'This week · In progress')).toEqual([
      '2026-11-30 – 2026-12-06 UTC',
      'This week · In progress',
    ])
    expect(computeLogAxisMin([null, 100, 500])).toBe(10)
    expect(computeLogAxisMin([null, 250, 500])).toBe(100)
    expect(computeLogAxisMin([null, 0])).toBeUndefined()
  })

  it('animates only on animationKey change, skips animation on visualKey/resize, and disables animation under reduced motion', () => {
    let reduced = false
    vi.stubGlobal('matchMedia', vi.fn(() => ({
      matches: reduced,
      media: '(prefers-reduced-motion: reduce)',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })))

    const data = { labels: ['12-01'], datasets: [{ label: 'model-alpha', data: [100] }] }
    const { rerender } = render(
      <InsightsBar data={data} animationKey="day:tokens:t1" visualKey="value:linear:en" />,
    )
    const first = captured.calls.at(-1)!
    expect(first.updateMode).toBeUndefined()
    expect(first.options.animation).toMatchObject({ duration: 420 })
    expect((first.options.transitions as { resize: { animation: { duration: number } } }).resize.animation.duration).toBe(0)

    // 纯画法切换（数值 -> 百分比）不播放入场动画。
    rerender(<InsightsBar data={data} animationKey="day:tokens:t1" visualKey="percent:linear:en" />)
    expect(captured.calls.at(-1)!.updateMode).toBe('none')

    // 查询/数据切换时恢复入场动画，并通过生命周期插件在切换时重置动画一次。
    rerender(<InsightsBar data={data} animationKey="week:tokens:t2" visualKey="percent:linear:en" />)
    const switched = captured.calls.at(-1)!
    expect(switched.updateMode).toBeUndefined()
    const plugin = switched.plugins[0] as { beforeDatasetsUpdate: (chart: unknown, args: { mode?: string }) => void }
    const fakeChart = { stop: vi.fn(), reset: vi.fn() }
    plugin.beforeDatasetsUpdate(fakeChart, { mode: 'default' })
    expect(fakeChart.reset).not.toHaveBeenCalled()
    plugin.beforeDatasetsUpdate(fakeChart, { mode: 'none' })
    expect(fakeChart.stop).toHaveBeenCalledTimes(1)
    expect(fakeChart.reset).not.toHaveBeenCalled()
    plugin.beforeDatasetsUpdate(fakeChart, { mode: 'resize' })
    expect(fakeChart.stop).toHaveBeenCalledTimes(2)
    expect(fakeChart.reset).not.toHaveBeenCalled()

    rerender(<InsightsBar data={data} animationKey="week:requests:t3" visualKey="percent:linear:en" />)
    plugin.beforeDatasetsUpdate(fakeChart, { mode: 'default' })
    expect(fakeChart.stop).toHaveBeenCalledTimes(3)
    expect(fakeChart.reset).toHaveBeenCalledTimes(1)

    // 同一 animationKey 再次更新不会重复重置。
    plugin.beforeDatasetsUpdate(fakeChart, { mode: 'default' })
    expect(fakeChart.reset).toHaveBeenCalledTimes(1)

    // 切换 animationKey 后若先触发一次 resize，不得把新 animationKey 提前标记为已播放。
    rerender(<InsightsBar data={data} animationKey="week:cost:t3b" visualKey="percent:linear:en" />)
    plugin.beforeDatasetsUpdate(fakeChart, { mode: 'resize' })
    expect(fakeChart.stop).toHaveBeenCalledTimes(4)
    expect(fakeChart.reset).toHaveBeenCalledTimes(1)
    plugin.beforeDatasetsUpdate(fakeChart, { mode: 'default' })
    expect(fakeChart.stop).toHaveBeenCalledTimes(5)
    expect(fakeChart.reset).toHaveBeenCalledTimes(2)

    // 减少动画模式下完全关闭动画。
    reduced = true
    rerender(<InsightsBar data={data} animationKey="week:cost:t4" visualKey="value:log:en" />)
    const reducedCall = captured.calls.at(-1)!
    expect(reducedCall.options.animation).toBe(false)
    expect(reducedCall.updateMode).toBe('none')
  })

  it('preserves entrance animation when container size changes in the same animationKey switch', () => {
    ensureInsightsChartsRegistered()
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-02T00:00:00.000Z'))

    let rafSeq = 0
    const rafQueue = new Map<number, FrameRequestCallback>()
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = ++rafSeq
      rafQueue.set(id, cb)
      return id
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      rafQueue.delete(id)
    })

    const resizeObservers: ResizeObserverCallback[] = []
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: ResizeObserverCallback) {
        resizeObservers.push(cb)
      }
      observe() {}
      disconnect() {}
    })

    const flushFrame = (advanceMs: number) => {
      vi.advanceTimersByTime(advanceMs)
      const pending = Array.from(rafQueue.entries())
      rafQueue.clear()
      for (const [, cb] of pending) {
        cb(Date.now())
      }
    }

    const baseData = { labels: ['12-01'], datasets: [{ label: 'model-alpha', data: [20] }] }
    const { container, rerender } = render(
      <InsightsBar data={baseData} animationKey="day:tokens:t1" visualKey="value:linear:en" />,
    )
    const lifecycleCall = captured.calls.at(-1)!
    const lifecyclePlugin = lifecycleCall.plugins[0] as Plugin<'bar'>

    const host = document.createElement('div')
    let hostHeight = 240.6
    const syncHostBox = () => {
      Object.defineProperty(host, 'clientWidth', { value: 400, configurable: true })
      Object.defineProperty(host, 'clientHeight', { value: Math.round(hostHeight), configurable: true })
      host.getBoundingClientRect = () => ({
        width: 400,
        height: hostHeight,
        top: 0,
        left: 0,
        right: 400,
        bottom: hostHeight,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      })
    }
    syncHostBox()
    const canvas = createStubCanvas()
    host.appendChild(canvas)
    container.appendChild(host)

    const chart = new ChartJS(canvas, {
      type: 'bar',
      data: {
        labels: ['12-01'],
        datasets: [{ label: 'model-alpha', data: [20] }],
      },
      options: {
        ...(lifecycleCall.options as ChartOptions<'bar'>),
        responsive: true,
        maintainAspectRatio: false,
        devicePixelRatio: 2,
        scales: {
          y: { type: 'linear', min: 0, max: 100 },
        },
      },
      plugins: [lifecyclePlugin],
    })

    try {
      // 初始入场动画播完。
      for (let i = 0; i < 6; i++) {
        flushFrame(100)
      }
      expect(chart.height).toBeCloseTo(240.6, 1)

      // 切换到花费指标的同时，容器高度发生变化（如底部图例行数变化）且 height * dpr 含小数部分。
      hostHeight = 280.6
      syncHostBox()
      rerender(<InsightsBar data={baseData} animationKey="day:cost:t1" visualKey="value:linear:en" />)

      // useLayoutEffect 已在入场动画开始前把画布同步到新高度。
      expect(chart.height).toBeCloseTo(280.6, 1)

      // react-chartjs-2 的 useEffect 写入新数据并启动 420ms 入场动画。
      chart.data.datasets[0].data = [80]
      chart.update(undefined)

      // 紧随其后到达的 ResizeObserver 报告同一新高度（即便 280.6 * 2 = 561.2 被 canvas.height 截断为 561），
      // 也不应通过重复 update('resize') 掐断入场动画。
      expect(resizeObservers.length).toBeGreaterThan(0)
      for (const cb of resizeObservers) {
        cb(
          [{ contentRect: { width: 400, height: 280.6 } } as ResizeObserverEntry],
          {} as ResizeObserver,
        )
      }

      // 推进两帧（第 1 帧触发 Chart.js throttled resize -> _resizeBeforeDraw，第 2 帧进入 draw），
      // 柱顶应仍在向目标值 80 插值，而非被提前瞬切。
      flushFrame(60)
      flushFrame(60)
      const midBar = chart.getDatasetMeta(0).data[0] as unknown as BarElement
      const expectedTargetY = chart.scales.y.getPixelForValue(80)
      const baselineY = chart.scales.y.getPixelForValue(0)
      expect(midBar.y).toBeGreaterThan(expectedTargetY + 10)
      expect(midBar.y).toBeLessThan(baselineY)

      // 继续推进至动画结束，平滑落到最终高度。
      for (let i = 0; i < 6; i++) {
        flushFrame(100)
      }
      const endBar = chart.getDatasetMeta(0).data[0] as unknown as BarElement
      expect(endBar.y).toBeCloseTo(expectedTargetY, 1)

      // 入场动画结束后，即使发生 < 1px 的微小尺寸变化（280.6 -> 280.8，2x DPR 下 bitmap 会被重写清空），
      // 也不得继续取消 update('resize')，必须重新绘制画布避免空白。
      const drawSpy = vi.spyOn(chart, 'draw')
      hostHeight = 280.8
      syncHostBox()
      chart.resize(400, 280.8)
      expect(chart.height).toBeCloseTo(280.8, 1)
      expect(drawSpy).toHaveBeenCalledTimes(1)

      // 后续真实的窗口缩放（高度变化 >= 1px）仍正常响应。
      hostHeight = 320.6
      syncHostBox()
      chart.resize(400, 320.6)
      expect(chart.height).toBeCloseTo(320.6, 1)

      // 保持小数高度（320.6，2x DPR）不变，再次切换 animationKey + data 时，
      // 动画中途若再触发一次同尺寸 resize，也应继续平滑插值而非跳变到终态。
      rerender(<InsightsBar data={baseData} animationKey="day:requests:t2" visualKey="value:linear:en" />)
      chart.data.datasets[0].data = [40]
      chart.update(undefined)
      for (const cb of resizeObservers) {
        cb(
          [{ contentRect: { width: 400, height: 320.6 } } as ResizeObserverEntry],
          {} as ResizeObserver,
        )
      }
      flushFrame(60)
      flushFrame(60)
      const secondMidBar = chart.getDatasetMeta(0).data[0] as unknown as BarElement
      const secondTargetY = chart.scales.y.getPixelForValue(40)
      const secondBaselineY = chart.scales.y.getPixelForValue(0)
      expect(secondMidBar.y).toBeGreaterThan(secondTargetY + 10)
      expect(secondMidBar.y).toBeLessThan(secondBaselineY)
      for (let i = 0; i < 6; i++) {
        flushFrame(100)
      }
      expect((chart.getDatasetMeta(0).data[0] as unknown as BarElement).y).toBeCloseTo(secondTargetY, 1)
    } finally {
      chart.destroy()
    }
  })

  it('does not freeze an active animation when only animationKey changes with unchanged container size', () => {
    ensureInsightsChartsRegistered()
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-02T00:00:00.000Z'))

    let rafSeq = 0
    const rafQueue = new Map<number, FrameRequestCallback>()
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = ++rafSeq
      rafQueue.set(id, cb)
      return id
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      rafQueue.delete(id)
    })

    const flushFrame = (advanceMs: number) => {
      vi.advanceTimersByTime(advanceMs)
      const pending = Array.from(rafQueue.entries())
      rafQueue.clear()
      for (const [, cb] of pending) {
        cb(Date.now())
      }
    }

    const stableData = { labels: ['12-01'], datasets: [{ label: 'model-alpha', data: [60] }] }
    const stableOptions: ChartOptions<'bar'> = { scales: { y: { type: 'linear', min: 0, max: 100 } } }
    const { container, rerender } = render(
      <InsightsBar data={stableData} options={stableOptions} animationKey="day:tokens:t1" visualKey="value:linear:en" />,
    )
    const lifecycleCall = captured.calls.at(-1)!
    const lifecyclePlugin = lifecycleCall.plugins[0] as Plugin<'bar'>

    const host = document.createElement('div')
    Object.defineProperty(host, 'clientWidth', { value: 400, configurable: true })
    Object.defineProperty(host, 'clientHeight', { value: 240, configurable: true })
    host.getBoundingClientRect = () => ({
      width: 400,
      height: 240,
      top: 0,
      left: 0,
      right: 400,
      bottom: 240,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })
    const canvas = createStubCanvas()
    host.appendChild(canvas)
    container.appendChild(host)

    const chart = new ChartJS(canvas, {
      type: 'bar',
      data: { labels: ['12-01'], datasets: [{ label: 'model-alpha', data: [60] }] },
      options: {
        ...(lifecycleCall.options as ChartOptions<'bar'>),
        responsive: false,
        maintainAspectRatio: false,
      },
      plugins: [lifecyclePlugin],
    })

    try {
      // 入场动画运行到一半时，仅更新 animationKey（data、options 与容器尺寸均不变）。
      flushFrame(120)
      const midBar = chart.getDatasetMeta(0).data[0] as unknown as BarElement
      const expectedTargetY = chart.scales.y.getPixelForValue(60)
      expect(midBar.y).toBeGreaterThan(expectedTargetY + 10)

      const stopSpy = vi.spyOn(chart, 'stop')
      rerender(
        <InsightsBar data={stableData} options={stableOptions} animationKey="day:cost:t1" visualKey="value:linear:en" />,
      )
      expect(stopSpy).not.toHaveBeenCalled()

      // 未被误停的动画继续顺利走完到目标值。
      for (let i = 0; i < 6; i++) {
        flushFrame(100)
      }
      const endBar = chart.getDatasetMeta(0).data[0] as unknown as BarElement
      expect(endBar.y).toBeCloseTo(expectedTargetY, 1)
    } finally {
      chart.destroy()
    }
  })

  it('keeps DonutChart stage geometry invariant across metrics while adapting long cost center values', () => {
    const slices: ShareSlice[] = [
      {
        key: 'model-alpha',
        label: 'model-alpha',
        color: '#7c3aed',
        isOther: false,
        rawValue: '1234567.89',
        numericValue: 1234567.89,
        sharePercent: 100,
      },
    ]

    const cases = [
      { rankBy: 'tokens' as const, centerValue: '1.00 M', size: 'default', wbrCount: 0 },
      { rankBy: 'requests' as const, centerValue: '999.99 K', size: 'default', wbrCount: 0 },
      { rankBy: 'cost' as const, centerValue: '$1,234.56', size: 'default', wbrCount: 1 },
      { rankBy: 'cost' as const, centerValue: '$12,345.67', size: 'compact', wbrCount: 1 },
      { rankBy: 'cost' as const, centerValue: '$1,234,567.89', size: 'tight', wbrCount: 2 },
      { rankBy: 'cost' as const, centerValue: '$12,345,678.90', size: 'dense', wbrCount: 2 },
      { rankBy: 'cost' as const, centerValue: '$1,234,567,890.12', size: 'dense', wbrCount: 3 },
    ]

    const { container, rerender } = render(
      <DonutChart
        slices={slices}
        rankBy={cases[0].rankBy}
        centerLabel="Total tokens"
        centerValue={cases[0].centerValue}
        animationKey="day:tokens:t1"
        visualKey="en"
        ariaLabel="Period share"
      />,
    )

    for (const tc of cases) {
      rerender(
        <DonutChart
          slices={slices}
          rankBy={tc.rankBy}
          centerLabel="Estimated cost"
          centerValue={tc.centerValue}
          animationKey={`day:${tc.rankBy}:${tc.centerValue}`}
          visualKey="en"
          ariaLabel="Period share"
        />,
      )
      const stage = container.querySelector('.insights-donut-stage') as HTMLElement
      const valueEl = container.querySelector('.insights-donut-center-value') as HTMLElement
      expect(stage).toHaveAttribute('data-metric', tc.rankBy)
      expect(valueEl).toHaveAttribute('data-value-size', tc.size)
      expect(valueEl).toHaveTextContent(tc.centerValue)
      expect(valueEl.querySelectorAll('wbr')).toHaveLength(tc.wbrCount)
    }

    // 确认样式表不再针对 data-metric="cost" 改写环形图舞台高度、宽度或中心定位。
    expect(insightsCss).not.toMatch(/\.insights-donut-stage\[data-metric="cost"\]/)
  })

  it('does not update a destroyed chart when the dialog closes immediately after a resize', () => {
    vi.useFakeTimers()
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect() {}
    })
    const data = { labels: ['12-01'], datasets: [{ label: 'Tokens', data: [100] }] }
    const { container } = render(<InsightsBar data={data} animationKey="detail:tokens" />)
    const canvas = container.appendChild(createStubCanvas())
    const chart = new ChartJS(canvas, {
      type: 'bar',
      data,
      options: {
        ...(captured.calls.at(-1)!.options as ChartOptions<'bar'>),
        animation: false,
        responsive: true,
        maintainAspectRatio: false,
      },
    })
    try {
      chart.resize(320, 180)
      expect(chart.width).toBe(320)
    } finally {
      chart.destroy()
    }
    expect(() => vi.runOnlyPendingTimers()).not.toThrow()
  })

  it('stops an active entrance animation before writing none-mode coordinates so final bar height matches new mode', () => {
    ensureInsightsChartsRegistered()
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-02T00:00:00.000Z'))

    let rafSeq = 0
    const rafQueue = new Map<number, FrameRequestCallback>()
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = ++rafSeq
      rafQueue.set(id, cb)
      return id
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      rafQueue.delete(id)
    })

    const flushFrame = (advanceMs: number) => {
      vi.advanceTimersByTime(advanceMs)
      const pending = Array.from(rafQueue.entries())
      rafQueue.clear()
      for (const [, cb] of pending) {
        cb(Date.now())
      }
    }

    const baseData = { labels: ['12-01'], datasets: [{ label: 'model-alpha', data: [20] }] }
    render(<InsightsBar data={baseData} animationKey="day:tokens:t1" visualKey="value:linear:en" />)
    const lifecycleCall = captured.calls.at(-1)!
    const lifecyclePlugin = lifecycleCall.plugins[0] as Plugin<'bar'>

    const canvas = createStubCanvas()
    const chart = new ChartJS(canvas, {
      type: 'bar',
      data: {
        labels: ['12-01'],
        datasets: [{ label: 'model-alpha', data: [20] }],
      },
      options: {
        ...(lifecycleCall.options as ChartOptions<'bar'>),
        responsive: false,
        maintainAspectRatio: false,
        scales: {
          y: { type: 'linear', min: 0, max: 100 },
        },
      },
      plugins: [lifecyclePlugin],
    })

    try {
      // 入场动画运行到一半（约 150ms），此时柱高正从 0 向上插值到 20。
      flushFrame(150)
      const barBeforeSwitch = chart.getDatasetMeta(0).data[0] as unknown as BarElement
      const expectedOldY = chart.scales.y.getPixelForValue(20)
      const expectedNewY = chart.scales.y.getPixelForValue(100)
      expect(barBeforeSwitch.y).toBeGreaterThan(expectedOldY)

      // 入场动画未结束时切到百分比模式（新值为 100），以 'none' 模式立即更新。
      chart.data.datasets[0].data = [100]
      chart.update('none')

      // 继续推进超过 420ms，确认旧入场动画已被彻底终止、不会把柱高写回旧值 20。
      for (let i = 0; i < 6; i++) {
        flushFrame(100)
      }
      const barAfterAnimation = chart.getDatasetMeta(0).data[0] as unknown as BarElement
      expect(barAfterAnimation.y).toBeCloseTo(expectedNewY, 1)
      expect(Math.abs(barAfterAnimation.y - expectedOldY)).toBeGreaterThan(20)
    } finally {
      chart.destroy()
    }
  })

  it('sorts models by bucket usage but keeps the Other aggregate last in the tooltip', () => {
    const chartData: TopModelsChartData = {
      starts: ['2026-12-01'],
      partial: [false],
      series: [
        { key: 'alpha', label: 'alpha', color: '#7c3aed', isOther: false, values: [10], rawValues: ['10'] },
        { key: 'beta', label: 'beta', color: '#06b6d4', isOther: false, values: [30], rawValues: ['30'] },
        { key: '__other__', label: '其他', color: '#94a3b8', isOther: true, values: [60], rawValues: ['60'] },
      ],
      bucketTotalsRaw: ['100'],
      bucketTotalsNumeric: [100],
      hasAnyData: true,
    }
    render(<StackedBar
      chartData={chartData} granularity="day" rankBy="tokens" valueMode="value" scaleMode="linear"
      animationKey="day:tokens:t1" visualKey="value:linear:zh" inProgressLabel="今天" totalLabel="合计"
      ariaLabel="Top Models" legendAriaLabel="切换模型系列显示"
    />)
    const { tooltip } = captured.calls.at(-1)!.options.plugins as {
      tooltip: { itemSort: (a: TooltipItem<'bar'>, b: TooltipItem<'bar'>) => number }
    }
    const items = chartData.series.map((series, datasetIndex) =>
      ({ datasetIndex, parsed: { y: series.values[0] } }) as TooltipItem<'bar'>)
    expect(items.sort(tooltip.itemSort).map(item => chartData.series[item.datasetIndex].label))
      .toEqual(['beta', 'alpha', '其他'])
  })

  it('computes tooltip footer totals from visible datasets in both percent and value modes', async () => {
    const user = userEvent.setup()
    const sampleData: TopModelsChartData = {
      starts: ['2026-12-01'],
      partial: [false],
      series: [
        {
          key: 'model-alpha',
          label: 'model-alpha',
          color: '#7c3aed',
          isOther: false,
          values: [60],
          rawValues: ['60'],
        },
        {
          key: 'model-beta',
          label: 'model-beta',
          color: '#06b6d4',
          isOther: false,
          values: [40],
          rawValues: ['40'],
        },
      ],
      bucketTotalsRaw: ['100'],
      bucketTotalsNumeric: [100],
      hasAnyData: true,
    }

    const { rerender } = render(
      <StackedBar
        chartData={sampleData}
        granularity="day"
        rankBy="tokens"
        valueMode="percent"
        scaleMode="linear"
        animationKey="day:tokens:t1"
        visualKey="percent:linear:en"
        inProgressLabel="Today"
        totalLabel="Total"
        ariaLabel="Top models"
        legendAriaLabel="Toggle model series"
      />,
    )

    const legendGroup = screen.getByRole('group', { name: 'Toggle model series' })
    const pctCallbacks = (captured.calls.at(-1)!.options.plugins as {
      tooltip: { callbacks: { footer: (items: TooltipItem<'bar'>[]) => string } }
    }).tooltip.callbacks
    const itemAlpha = { dataIndex: 0, datasetIndex: 0, parsed: { y: 60 } } as TooltipItem<'bar'>
    const itemBeta = { dataIndex: 0, datasetIndex: 1, parsed: { y: 40 } } as TooltipItem<'bar'>

    expect(pctCallbacks.footer([itemAlpha, itemBeta])).toBe('Total: 100.0% (100)')
    // 隐藏 model-alpha 后，百分比与括号内原值均只统计可见项 model-beta。
    await user.click(within(legendGroup).getByRole('button', { name: 'model-alpha' }))
    expect(pctCallbacks.footer([itemBeta])).toBe('Total: 40.0% (40)')

    // 数值模式同样只合计可见项（先恢复 model-alpha 再隐藏验证两次状态）。
    rerender(
      <StackedBar
        chartData={sampleData}
        granularity="day"
        rankBy="tokens"
        valueMode="value"
        scaleMode="linear"
        animationKey="day:tokens:t1"
        visualKey="value:linear:en"
        inProgressLabel="Today"
        totalLabel="Total"
        ariaLabel="Top models"
        legendAriaLabel="Toggle model series"
      />,
    )
    const valCallbacks = (captured.calls.at(-1)!.options.plugins as {
      tooltip: { callbacks: { footer: (items: TooltipItem<'bar'>[]) => string } }
    }).tooltip.callbacks
    expect(valCallbacks.footer([itemBeta])).toBe('Total: 40')
    await user.click(within(legendGroup).getByRole('button', { name: 'model-alpha' }))
    expect(valCallbacks.footer([itemAlpha, itemBeta])).toBe('Total: 100')

    // 花费模式：全可见时保留接口整桶原值（$0.01），隐藏模型后仅按可见分项求和。
    const costData: TopModelsChartData = {
      starts: ['2026-12-01'],
      partial: [false],
      series: [
        {
          key: 'model-alpha',
          label: 'model-alpha',
          color: '#7c3aed',
          isOther: false,
          values: [50],
          rawValues: ['0.01'],
        },
        {
          key: 'model-beta',
          label: 'model-beta',
          color: '#06b6d4',
          isOther: false,
          values: [50],
          rawValues: ['0.01'],
        },
      ],
      bucketTotalsRaw: ['0.01'],
      bucketTotalsNumeric: [0.01],
      hasAnyData: true,
    }
    rerender(
      <StackedBar
        chartData={costData}
        granularity="day"
        rankBy="cost"
        valueMode="percent"
        scaleMode="linear"
        animationKey="day:cost:t1"
        visualKey="percent:linear:en"
        inProgressLabel="Today"
        totalLabel="Total"
        ariaLabel="Top models"
        legendAriaLabel="Toggle model series"
      />,
    )
    const costCallbacks = (captured.calls.at(-1)!.options.plugins as {
      tooltip: { callbacks: { footer: (items: TooltipItem<'bar'>[]) => string } }
    }).tooltip.callbacks
    const costAlpha = { dataIndex: 0, datasetIndex: 0, parsed: { y: 50 } } as TooltipItem<'bar'>
    const costBeta = { dataIndex: 0, datasetIndex: 1, parsed: { y: 50 } } as TooltipItem<'bar'>
    expect(costCallbacks.footer([costAlpha, costBeta])).toBe('Total: 100.0% ($0.01)')
    await user.click(within(legendGroup).getByRole('button', { name: 'model-alpha' }))
    expect(costCallbacks.footer([costBeta])).toBe('Total: 50.0% ($0.01)')

    const largeCost = {
      ...costData,
      series: costData.series.map((ds) => ({ ...ds, rawValues: ['1234567.89'] })),
      bucketTotalsRaw: ['2469135.78'],
      bucketTotalsNumeric: [2469135.78],
    }
    rerender(<StackedBar
      chartData={largeCost} granularity="day" rankBy="cost" valueMode="percent" scaleMode="linear"
      animationKey="day:cost:t2" visualKey="percent:linear:en" inProgressLabel="Today"
      totalLabel="Total" ariaLabel="Top models" legendAriaLabel="Toggle model series"
    />)
    const { tooltip } = captured.calls.at(-1)!.options.plugins as {
      tooltip: { callbacks: {
        label: (item: TooltipItem<'bar'>) => string | string[]
        footer: (items: TooltipItem<'bar'>[]) => string
      } }
    }
    const ctx = createStubCanvas().getContext('2d')!
    const item = (width: number) => ({ ...costBeta, dataset: { label: 'model-beta' }, chart: { ctx, width } }) as TooltipItem<'bar'>
    expect(tooltip.callbacks.label(item(640))).toBe(' model-beta: 50.0% ($1,234,567.89)')
    expect(tooltip.callbacks.label(item(180))).toEqual([' model-beta:', ' 50.0% ($1,234,567.89)'])
    expect(tooltip.callbacks.footer([costAlpha, costBeta])).toBe('Total: 100.0% ($2,469,135.78)')
    await user.click(within(legendGroup).getByRole('button', { name: 'model-alpha' }))
    expect(tooltip.callbacks.footer([costBeta])).toBe('Total: 50.0% ($1,234,567.89)')
  })

  it('labels tiny positive percent-mode segments as <0.1% in the tooltip', async () => {
    const user = userEvent.setup()
    const sampleData: TopModelsChartData = {
      starts: ['2026-12-01'],
      partial: [false],
      series: [
        {
          key: 'model-alpha',
          label: 'model-alpha',
          color: '#7c3aed',
          isOther: false,
          values: [99.9999],
          rawValues: ['999999'],
        },
        {
          key: 'model-beta',
          label: 'model-beta',
          color: '#06b6d4',
          isOther: false,
          values: [0.0001],
          rawValues: ['1'],
        },
      ],
      bucketTotalsRaw: ['1000000'],
      bucketTotalsNumeric: [1000000],
      hasAnyData: true,
    }

    render(
      <StackedBar
        chartData={sampleData}
        granularity="day"
        rankBy="tokens"
        valueMode="percent"
        scaleMode="linear"
        animationKey="day:tokens:tiny"
        visualKey="percent:linear:en"
        inProgressLabel="Today"
        totalLabel="Total"
        ariaLabel="Top models"
        legendAriaLabel="Toggle model series"
      />,
    )

    const callbacks = (captured.calls.at(-1)!.options.plugins as {
      tooltip: {
        callbacks: {
          label: (item: TooltipItem<'bar'>) => string
          footer: (items: TooltipItem<'bar'>[]) => string
        }
      }
    }).tooltip.callbacks
    const tinyItem = {
      dataIndex: 0,
      datasetIndex: 1,
      parsed: { y: 0.0001 },
      dataset: { label: 'model-beta' },
    } as unknown as TooltipItem<'bar'>
    const bigItem = {
      dataIndex: 0,
      datasetIndex: 0,
      parsed: { y: 99.9999 },
      dataset: { label: 'model-alpha' },
    } as unknown as TooltipItem<'bar'>

    expect(callbacks.label(tinyItem)).toBe(' model-beta: <0.1% (1)')
    expect(callbacks.label(bigItem)).toBe(' model-alpha: 100.0% (1.00 M)')

    // 隐藏大模型后只剩极小的可见项时，合计也显示 <0.1%，与各行一致。
    const legendGroup = screen.getByRole('group', { name: 'Toggle model series' })
    await user.click(within(legendGroup).getByRole('button', { name: 'model-alpha' }))
    expect(callbacks.footer([tinyItem])).toBe('Total: <0.1% (1)')
  })

  it('excludes hidden tiny models whose rounded percent height is 0 from tooltip totals', async () => {
    const user = userEvent.setup()
    const tinyCostData: TopModelsChartData = {
      starts: ['2026-12-01'],
      partial: [false],
      series: [
        {
          key: 'model-alpha',
          label: 'model-alpha',
          color: '#7c3aed',
          isOther: false,
          values: [100],
          rawValues: ['201.00'],
        },
        {
          key: 'model-tiny',
          label: 'model-tiny',
          color: '#06b6d4',
          isOther: false,
          // 百分比模式下 $0.01 / $201.01 舍入后柱高为 0，不会被 tooltip.filter 纳入 items。
          values: [0],
          rawValues: ['0.01'],
        },
      ],
      bucketTotalsRaw: ['201.01'],
      bucketTotalsNumeric: [201.01],
      hasAnyData: true,
    }

    render(
      <StackedBar
        chartData={tinyCostData}
        granularity="day"
        rankBy="cost"
        valueMode="percent"
        scaleMode="linear"
        animationKey="day:cost:tiny"
        visualKey="percent:linear:en"
        inProgressLabel="Today"
        totalLabel="Total"
        ariaLabel="Top models"
        legendAriaLabel="Toggle model series"
      />,
    )

    const legendGroup = screen.getByRole('group', { name: 'Toggle model series' })
    const callbacks = (captured.calls.at(-1)!.options.plugins as {
      tooltip: { callbacks: { footer: (items: TooltipItem<'bar'>[]) => string } }
    }).tooltip.callbacks
    const itemAlpha = { dataIndex: 0, datasetIndex: 0, parsed: { y: 100 } } as TooltipItem<'bar'>

    // 全部可见时即使 tooltip items 因舍入为 0 不包含 model-tiny，仍沿用接口整桶原值 $201.01。
    expect(callbacks.footer([itemAlpha])).toBe('Total: 100.0% ($201.01)')

    // 隐藏 model-tiny 后，合计不再包含被隐藏的 $0.01。
    const tinyBtn = within(legendGroup).getByRole('button', { name: 'model-tiny' })
    await user.click(tinyBtn)
    expect(tinyBtn).toHaveAttribute('aria-pressed', 'false')
    expect(callbacks.footer([itemAlpha])).toBe('Total: 100.0% ($201.00)')

    // 恢复 model-tiny 可见后，整桶原值恢复为 $201.01。
    await user.click(tinyBtn)
    expect(tinyBtn).toHaveAttribute('aria-pressed', 'true')
    expect(callbacks.footer([itemAlpha])).toBe('Total: 100.0% ($201.01)')
  })

  it('keeps visible tiny models in the raw sum when another model is hidden across cost and count metrics', async () => {
    const user = userEvent.setup()
    const threeSeriesCost: TopModelsChartData = {
      starts: ['2026-12-01'],
      partial: [false],
      series: [
        {
          key: 'model-alpha',
          label: 'model-alpha',
          color: '#7c3aed',
          isOther: false,
          values: [95.3],
          rawValues: ['201.00'],
        },
        {
          key: 'model-tiny',
          label: 'model-tiny',
          color: '#06b6d4',
          isOther: false,
          values: [0],
          rawValues: ['0.01'],
        },
        {
          key: 'model-gamma',
          label: 'model-gamma',
          color: '#10b981',
          isOther: false,
          values: [4.7],
          rawValues: ['10.00'],
        },
      ],
      bucketTotalsRaw: ['211.01'],
      bucketTotalsNumeric: [211.01],
      hasAnyData: true,
    }

    const { rerender } = render(
      <StackedBar
        chartData={threeSeriesCost}
        granularity="day"
        rankBy="cost"
        valueMode="percent"
        scaleMode="linear"
        animationKey="day:cost:tiny-3"
        visualKey="percent:linear:en"
        inProgressLabel="Today"
        totalLabel="Total"
        ariaLabel="Top models"
        legendAriaLabel="Toggle model series"
      />,
    )

    const legendGroup = screen.getByRole('group', { name: 'Toggle model series' })
    const costCallbacks = (captured.calls.at(-1)!.options.plugins as {
      tooltip: { callbacks: { footer: (items: TooltipItem<'bar'>[]) => string } }
    }).tooltip.callbacks
    const itemAlpha = { dataIndex: 0, datasetIndex: 0, parsed: { y: 95.3 } } as TooltipItem<'bar'>

    // 隐藏 model-gamma 后，仍可见的 model-alpha ($201.00) 与 model-tiny ($0.01) 保持精确求和 $201.01。
    await user.click(within(legendGroup).getByRole('button', { name: 'model-gamma' }))
    expect(costCallbacks.footer([itemAlpha])).toBe('Total: 95.3% ($201.01)')

    // 再隐藏 model-tiny 后，仅统计 model-alpha ($201.00)。
    await user.click(within(legendGroup).getByRole('button', { name: 'model-tiny' }))
    expect(costCallbacks.footer([itemAlpha])).toBe('Total: 95.3% ($201.00)')

    // 计数类指标同样按显隐状态用 BigInt 合计可见项。
    const reqData: TopModelsChartData = {
      starts: ['2026-12-01'],
      partial: [false],
      series: [
        {
          key: 'model-alpha',
          label: 'model-alpha',
          color: '#7c3aed',
          isOther: false,
          values: [100],
          rawValues: ['900'],
        },
        {
          key: 'model-tiny',
          label: 'model-tiny',
          color: '#06b6d4',
          isOther: false,
          values: [0],
          rawValues: ['1'],
        },
      ],
      bucketTotalsRaw: ['901'],
      bucketTotalsNumeric: [901],
      hasAnyData: true,
    }
    rerender(
      <StackedBar
        chartData={reqData}
        granularity="day"
        rankBy="requests"
        valueMode="percent"
        scaleMode="linear"
        animationKey="day:requests:tiny-2"
        visualKey="percent:linear:en"
        inProgressLabel="Today"
        totalLabel="Total"
        ariaLabel="Top models"
        legendAriaLabel="Toggle model series"
      />,
    )
    const reqCallbacks = (captured.calls.at(-1)!.options.plugins as {
      tooltip: { callbacks: { footer: (items: TooltipItem<'bar'>[]) => string } }
    }).tooltip.callbacks
    const reqAlpha = { dataIndex: 0, datasetIndex: 0, parsed: { y: 100 } } as TooltipItem<'bar'>
    expect(reqCallbacks.footer([reqAlpha])).toBe('Total: 100.0% (901)')
    await user.click(within(legendGroup).getByRole('button', { name: 'model-tiny' }))
    expect(reqCallbacks.footer([reqAlpha])).toBe('Total: 100.0% (900)')
  })

  it('avoids duplicate y-axis labels for small cost ranges and enforces integer ticks for count metrics', () => {
    ensureInsightsChartsRegistered()
    // 花费最大 $2 时相邻刻度 0 / 0.5 / 1 / 1.5 / 2 必须全部可区分。
    const costTicks = [0, 0.5, 1, 1.5, 2].map((value) => ({ value }))
    const costStep = computeTickStep(costTicks)
    expect(costStep).toBe(0.5)
    const costLabels = costTicks.map((t) => formatAxisNumber(t.value, 'cost', false, costStep))
    expect(costLabels).toEqual(['$0', '$0.50', '$1.00', '$1.50', '$2.00'])
    expect(new Set(costLabels).size).toBe(costLabels.length)

    const tinyCostTicks = [0, 0.005, 0.01].map((value) => ({ value }))
    const tinyStep = computeTickStep(tinyCostTicks)
    expect(tinyCostTicks.map((t) => formatAxisNumber(t.value, 'cost', false, tinyStep))).toEqual([
      '$0',
      '$0.005',
      '$0.010',
    ])

    // 整数花费步长保持简洁（$0, $1, $2）。
    const wholeCostTicks = [0, 1, 2].map((value) => ({ value }))
    expect(wholeCostTicks.map((t) => formatAxisNumber(t.value, 'cost', false, computeTickStep(wholeCostTicks)))).toEqual([
      '$0',
      '$1',
      '$2',
    ])

    // 真实 Chart.js 实例验证：次数最大 2 只生成整数刻度，花费最大 $2 无重复标签。
    const smallChartData: TopModelsChartData = {
      starts: ['2026-12-01'],
      partial: [false],
      series: [
        {
          key: 'model-alpha',
          label: 'model-alpha',
          color: '#7c3aed',
          isOther: false,
          values: [2],
          rawValues: ['2'],
        },
      ],
      bucketTotalsRaw: ['2'],
      bucketTotalsNumeric: [2],
      hasAnyData: true,
    }
    const { rerender } = render(
      <StackedBar
        chartData={smallChartData}
        granularity="day"
        rankBy="requests"
        valueMode="value"
        scaleMode="linear"
        animationKey="day:requests:t1"
        visualKey="value:linear:en"
        inProgressLabel="Today"
        totalLabel="Total"
        ariaLabel="Top models"
        legendAriaLabel="Toggle model series"
      />,
    )
    const reqOptions = captured.calls.at(-1)!.options as ChartOptions<'bar'>
    const reqY = (reqOptions.scales as { y: { ticks: { precision?: number; callback: (v: number, i: number, ticks: { value: number }[]) => string | null } } }).y
    expect(reqY.ticks.precision).toBe(0)
    expect(reqY.ticks.callback(1.5, 1, [{ value: 0 }, { value: 1.5 }, { value: 2 }])).toBeNull()

    const reqCanvas = createStubCanvas()
    const reqChart = new ChartJS(reqCanvas, {
      type: 'bar',
      data: { labels: ['12-01'], datasets: [{ label: 'model-alpha', data: [2], stack: 'models' }] },
      options: { ...reqOptions, responsive: false, maintainAspectRatio: false, animation: false },
    })
    try {
      const generatedReqLabels = reqChart.scales.y.ticks.map((t) => t.label).filter(Boolean)
      expect(generatedReqLabels).toEqual(['0', '1', '2'])
      expect(new Set(generatedReqLabels).size).toBe(generatedReqLabels.length)
    } finally {
      reqChart.destroy()
    }

    rerender(
      <StackedBar
        chartData={{
          ...smallChartData,
          series: [{ ...smallChartData.series[0], rawValues: ['2.00'] }],
          bucketTotalsRaw: ['2.00'],
        }}
        granularity="day"
        rankBy="cost"
        valueMode="value"
        scaleMode="linear"
        animationKey="day:cost:t1"
        visualKey="value:linear:en"
        inProgressLabel="Today"
        totalLabel="Total"
        ariaLabel="Top models"
        legendAriaLabel="Toggle model series"
      />,
    )
    const costOptions = captured.calls.at(-1)!.options as ChartOptions<'bar'>
    const costCanvas = createStubCanvas()
    const costChart = new ChartJS(costCanvas, {
      type: 'bar',
      data: { labels: ['12-01'], datasets: [{ label: 'model-alpha', data: [2], stack: 'models' }] },
      options: { ...costOptions, responsive: false, maintainAspectRatio: false, animation: false },
    })
    try {
      const generatedCostLabels = costChart.scales.y.ticks.map((t) => t.label).filter(Boolean)
      expect(generatedCostLabels.length).toBeGreaterThanOrEqual(3)
      expect(new Set(generatedCostLabels).size).toBe(generatedCostLabels.length)
    } finally {
      costChart.destroy()
    }
  })

  it.each(['linear', 'log'] as const)('keeps full dollar amounts on the %s cost axis', (scaleMode) => {
    const data: TopModelsChartData = {
      starts: ['2026-12-01'], partial: [false], hasAnyData: true,
      series: [{ key: 'alpha', label: 'alpha', color: '#7c3aed', isOther: false, values: [1e9], rawValues: ['1000000000.00'] }],
      bucketTotalsRaw: ['1000000000.00'], bucketTotalsNumeric: [1e9],
    }
    render(<StackedBar
      chartData={data} granularity="day" rankBy="cost" valueMode="value" scaleMode={scaleMode}
      animationKey="day:cost:t1" visualKey={`value:${scaleMode}:en`} inProgressLabel="Today"
      totalLabel="Total" ariaLabel="Top models" legendAriaLabel="Toggle model series"
    />)
    const { y } = captured.calls.at(-1)!.options.scales as {
      y: { ticks: { callback: (value: number, idx: number, ticks: { value: number }[]) => string | null } }
    }
    const ticks = [1e8, 1e9].map((value) => ({ value }))
    expect(y.ticks.callback(1e9, 1, ticks)).toBe('$1,000,000,000')
    if (scaleMode === 'log') expect(y.ticks.callback(5e8, 0, ticks)).toBeNull()
  })

  it('renders an HTML button legend with keyboard toggle, aria-pressed state, and Chart.js visibility updates', async () => {
    const user = userEvent.setup()
    const sampleData: TopModelsChartData = {
      starts: ['2026-12-01'],
      partial: [false],
      series: [
        {
          key: 'model-alpha-long-name-2026-preview',
          label: 'model-alpha-long-name-2026-preview',
          color: '#7c3aed',
          isOther: false,
          values: [600],
          rawValues: ['600'],
        },
        {
          key: '__other__',
          label: 'Other',
          color: '#94a3b8',
          isOther: true,
          values: [400],
          rawValues: ['400'],
        },
      ],
      bucketTotalsRaw: ['1000'],
      bucketTotalsNumeric: [1000],
      hasAnyData: true,
    }

    const { rerender } = render(
      <StackedBar
        chartData={sampleData}
        granularity="day"
        rankBy="tokens"
        valueMode="value"
        scaleMode="linear"
        animationKey="day:tokens:t1"
        visualKey="value:linear:en"
        inProgressLabel="Today"
        totalLabel="Total"
        ariaLabel="Top models"
        legendAriaLabel="Toggle model series"
      />,
    )

    // 关闭 Chart.js 内置 Canvas 图例。
    expect((captured.calls.at(-1)!.options.plugins as { legend: { display: boolean } }).legend.display).toBe(false)

    const legendGroup = screen.getByRole('group', { name: 'Toggle model series' })
    const alphaBtn = within(legendGroup).getByRole('button', { name: 'model-alpha-long-name-2026-preview' })
    const otherBtn = within(legendGroup).getByRole('button', { name: 'Other' })
    expect(alphaBtn).toHaveAttribute('aria-pressed', 'true')
    expect(otherBtn).toHaveAttribute('aria-pressed', 'true')
    expect(alphaBtn.querySelector('.insights-color-dot')).toHaveStyle({ backgroundColor: '#7c3aed' })
    expect(otherBtn.querySelector('.insights-color-dot')).toHaveStyle({ backgroundColor: '#94a3b8' })

    // 键盘聚焦后按 Enter 隐藏，按 Space 恢复；均走 setDatasetVisibility + update('none')。
    alphaBtn.focus()
    expect(alphaBtn).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(alphaBtn).toHaveAttribute('aria-pressed', 'false')
    expect(alphaBtn).toHaveClass('is-hidden')
    expect(captured.barChart!.setDatasetVisibility).toHaveBeenCalledWith(0, false)
    expect(captured.barChart!.update).toHaveBeenCalledWith('none')

    await user.keyboard(' ')
    expect(alphaBtn).toHaveAttribute('aria-pressed', 'true')
    expect(alphaBtn).not.toHaveClass('is-hidden')
    expect(captured.barChart!.setDatasetVisibility).toHaveBeenLastCalledWith(0, true)
    expect(captured.barChart!.update).toHaveBeenLastCalledWith('none')

    // 点击隐藏后切换查询（animationKey 变化），自动恢复可见。
    await user.click(otherBtn)
    expect(otherBtn).toHaveAttribute('aria-pressed', 'false')
    rerender(
      <StackedBar
        chartData={sampleData}
        granularity="week"
        rankBy="tokens"
        valueMode="value"
        scaleMode="linear"
        animationKey="week:tokens:t2"
        visualKey="value:linear:en"
        inProgressLabel="This week"
        totalLabel="Total"
        ariaLabel="Top models"
        legendAriaLabel="Toggle model series"
      />,
    )
    expect(otherBtn).toHaveAttribute('aria-pressed', 'true')
    expect(captured.barChart!.setDatasetVisibility).toHaveBeenCalledWith(1, true)
    expect(captured.barChart!.isDatasetVisible(1)).toBe(true)

    // 切回之前缓存的同一快照（animationKey 回到 day:tokens:t1）后，仍全部保持可见。
    rerender(
      <StackedBar
        chartData={sampleData}
        granularity="day"
        rankBy="tokens"
        valueMode="value"
        scaleMode="linear"
        animationKey="day:tokens:t1"
        visualKey="value:linear:en"
        inProgressLabel="Today"
        totalLabel="Total"
        ariaLabel="Top models"
        legendAriaLabel="Toggle model series"
      />,
    )
    expect(alphaBtn).toHaveAttribute('aria-pressed', 'true')
    expect(alphaBtn).not.toHaveClass('is-hidden')
    expect(otherBtn).toHaveAttribute('aria-pressed', 'true')
    expect(otherBtn).not.toHaveClass('is-hidden')
    expect(captured.barChart!.isDatasetVisible(0)).toBe(true)
    expect(captured.barChart!.isDatasetVisible(1)).toBe(true)
  })

  it('configures TokenProfileChart with independent non-zero y-axis, gap-breaking nulls, hollow in-progress point, and adaptive tick labels', () => {
    const ratioMetric: TokenProfileMetric = {
      key: 'outputInputRatio',
      kind: 'percent',
      color: '#3b82f6',
      boundedPercent: false,
      periodValue: 0.67,
      periodExactRaw: null,
      periodFormatted: '0.67%',
      values: [null, 0.62, null, 0.71, 0.65],
      bucketFormatted: [null, '0.62%', null, '0.71%', '0.65%'],
    }
    const avgMetric: TokenProfileMetric = {
      key: 'avgTokensPerRequest',
      kind: 'count',
      color: '#7c3aed',
      boundedPercent: false,
      periodValue: 129032.26,
      periodExactRaw: '129032',
      periodFormatted: '129.03 K',
      values: [null, 125000, null, 132000, 129000],
      bucketFormatted: [null, '125.00 K', null, '132.00 K', '129.00 K'],
    }

    const { rerender } = render(
      <TokenProfileChart
        starts={['2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02']}
        partial={[false, false, false, false, true]}
        metric={ratioMetric}
        granularity="day"
        animationKey="profile:day:t1"
        visualKey="en"
        label="Output / Input"
        inProgressLabel="Today · In progress"
        ariaLabel="Output / Input trend chart"
      />,
    )

    const pctCall = captured.lineCalls.at(-1)!
    expect(pctCall.data.labels).toEqual(['11-28', '11-29', '11-30', '12-01', '12-02*'])
    const pctDataset = (pctCall.data.datasets as Array<{
      data: (number | null)[]
      spanGaps: boolean
      pointRadius: number[]
      pointBackgroundColor: string[]
      pointBorderWidth: number[]
    }>)[0]
    expect(pctDataset.data).toEqual([null, 0.62, null, 0.71, 0.65])
    expect(pctDataset.spanGaps).toBe(false)
    // 空桶无点，进行中桶沿用弹窗折线的空心加粗圆点样式。
    expect(pctDataset.pointRadius).toEqual([0, 2, 0, 2, 3.5])
    expect(pctDataset.pointBackgroundColor[3]).toBe('#3b82f6')
    expect(pctDataset.pointBackgroundColor[4]).toBe('#ffffff')
    expect(pctDataset.pointBorderWidth[3]).toBe(1.5)
    expect(pctDataset.pointBorderWidth[4]).toBe(2)

    const pctY = (pctCall.options.scales as {
      y: {
        beginAtZero: boolean
        ticks: { maxTicksLimit: number; callback: (v: number, i: number, ticks: { value: number }[]) => string }
      }
    }).y
    expect(pctY.beginAtZero).toBe(false)
    expect(pctY.ticks.maxTicksLimit).toBe(4)
    const smallPctTicks = [0.6, 0.65, 0.7, 0.75].map((value) => ({ value }))
    expect(smallPctTicks.map((t, i) => pctY.ticks.callback(t.value, i, smallPctTicks))).toEqual([
      '0.6%',
      '0.65%',
      '0.7%',
      '0.75%',
    ])
    expect(formatRatioAxisPercent(91.5, 0.5)).toBe('91.5%')
    expect(formatRatioAxisPercent(40, 10)).toBe('40%')

    const pctTooltip = (pctCall.options.plugins as {
      tooltip: {
        callbacks: {
          title: (items: TooltipItem<'line'>[]) => string | string[]
          label: (item: TooltipItem<'line'>) => string
        }
      }
    }).tooltip
    const partialItem = { dataIndex: 4, parsed: { y: 0.65 } } as TooltipItem<'line'>
    const completeItem = { dataIndex: 1, parsed: { y: 0.62 } } as TooltipItem<'line'>
    expect(pctTooltip.callbacks.title([partialItem])).toEqual(['2026-12-02 UTC', 'Today · In progress'])
    expect(pctTooltip.callbacks.title([completeItem])).toBe('2026-11-29 UTC')
    expect(pctTooltip.callbacks.label(partialItem)).toBe(' Output / Input: 0.65%')

    // 平均每次请求 Tokens 使用数量格式纵轴（例如 129K）与完整周标题。
    rerender(
      <TokenProfileChart
        starts={['2026-11-02', '2026-11-09', '2026-11-16', '2026-11-23', '2026-11-30']}
        partial={[false, false, false, false, true]}
        metric={avgMetric}
        granularity="week"
        animationKey="profile:week:t2"
        visualKey="en"
        label="Avg Tokens / Request"
        inProgressLabel="This week · In progress"
        ariaLabel="Avg Tokens / Request trend chart"
      />,
    )

    const countCall = captured.lineCalls.at(-1)!
    const countY = (countCall.options.scales as {
      y: {
        beginAtZero: boolean
        ticks: { callback: (v: number, i: number, ticks: { value: number }[]) => string }
      }
    }).y
    expect(countY.beginAtZero).toBe(false)
    const countTicks = [125_000, 129_000, 133_000].map((value) => ({ value }))
    expect(countTicks.map((t, i) => countY.ticks.callback(t.value, i, countTicks))).toEqual([
      '125K',
      '129K',
      '133K',
    ])
    const countTooltip = (countCall.options.plugins as {
      tooltip: {
        callbacks: {
          title: (items: TooltipItem<'line'>[]) => string | string[]
          label: (item: TooltipItem<'line'>) => string
        }
      }
    }).tooltip
    const weekPartial = { dataIndex: 4, parsed: { y: 129000 } } as TooltipItem<'line'>
    expect(countTooltip.callbacks.title([weekPartial])).toEqual([
      '2026-11-30 – 2026-12-06 UTC',
      'This week · In progress',
    ])
    expect(countTooltip.callbacks.label(weekPartial)).toBe(' Avg Tokens / Request: 129.00 K')

    // 真实 Chart.js 实例验证：0.62%–0.71% 纵轴不强从 0 起步，且生成 3–4 个不重复刻度。
    ensureInsightsChartsRegistered()
    const pctCanvas = createStubCanvas()
    const pctChart = new ChartJS(pctCanvas, {
      type: 'line',
      data: pctCall.data as { labels: string[]; datasets: { data: (number | null)[] }[] },
      options: { ...(pctCall.options as ChartOptions<'line'>), responsive: false, maintainAspectRatio: false, animation: false },
    })
    try {
      const yScale = pctChart.scales.y
      const labels = yScale.ticks.map((t) => t.label).filter(Boolean)
      expect(yScale.min).toBeGreaterThan(0)
      expect(yScale.max).toBeLessThan(1)
      expect(labels.length).toBeGreaterThanOrEqual(3)
      expect(labels.length).toBeLessThanOrEqual(4)
      expect(new Set(labels).size).toBe(labels.length)
    } finally {
      pctChart.destroy()
    }
  })

  it('keeps bounded percent TokenProfileChart ticks within [0, 100] in Chart.js when data approaches 100% or 0%', () => {
    ensureInsightsChartsRegistered()
    const runBoundedChart = (values: (number | null)[], boundedPercent = true) => {
      const metric: TokenProfileMetric = {
        key: boundedPercent ? 'cacheHitRate' : 'outputInputRatio',
        kind: 'percent',
        color: '#10b981',
        boundedPercent,
        periodValue: values.at(-1) ?? null,
        periodExactRaw: null,
        periodFormatted: '—',
        values,
        bucketFormatted: values.map((v) => (v === null ? null : `${v}%`)),
      }
      const { unmount } = render(
        <TokenProfileChart
          starts={['2026-11-30', '2026-12-01', '2026-12-02']}
          partial={[false, false, true]}
          metric={metric}
          granularity="day"
          animationKey="profile:day:bounded"
          visualKey="en"
          label="Cache Hit Rate"
          inProgressLabel="Today · In progress"
          ariaLabel="Cache Hit Rate trend chart"
        />,
      )
      const call = captured.lineCalls.at(-1)!
      unmount()

      const canvas = createStubCanvas()
      const chart = new ChartJS(canvas, {
        type: 'line',
        data: call.data as { labels: string[]; datasets: { data: (number | null)[] }[] },
        options: { ...(call.options as ChartOptions<'line'>), responsive: false, maintainAspectRatio: false, animation: false },
      })
      try {
        return {
          min: chart.scales.y.min,
          max: chart.scales.y.max,
          ticks: chart.scales.y.ticks.map((t) => t.value),
        }
      } finally {
        chart.destroy()
      }
    }

    for (const values of [
      [90, 99, 100],
      [98.5, 99.6, 100],
      [100, 100, 100],
      [0, 5, 10],
      [0, 0, 0],
    ]) {
      const result = runBoundedChart(values, true)
      expect(result.max).toBeLessThanOrEqual(100)
      expect(Math.max(...result.ticks)).toBeLessThanOrEqual(100)
      expect(result.min).toBeGreaterThanOrEqual(0)
      expect(Math.min(...result.ticks)).toBeGreaterThanOrEqual(0)
    }

    // 非有界百分比（Output / Input）仍允许突破 100%。
    const unbounded = runBoundedChart([95, 110, 130], false)
    expect(unbounded.max).toBeGreaterThanOrEqual(130)
    expect(unbounded.min).toBeGreaterThanOrEqual(0)
  })

  it('wraps partial week tooltip titles onto two lines across Top Models and model detail charts', () => {
    const starts = ['2026-12-07', '2026-12-14']
    const partial = [false, true]
    const expectedPartial = ['2026-12-14 – 2026-12-20 UTC', 'This week · In progress']

    render(
      <StackedBar
        chartData={{
          starts,
          partial,
          series: [
            { key: 'alpha', label: 'alpha', color: '#7c3aed', isOther: false, values: [10, 20], rawValues: ['10', '20'] },
          ],
          bucketTotalsRaw: ['10', '20'],
          bucketTotalsNumeric: [10, 20],
          hasAnyData: true,
        }}
        granularity="week"
        rankBy="tokens"
        valueMode="value"
        scaleMode="linear"
        animationKey="week:tokens:t1"
        visualKey="value:linear:en"
        inProgressLabel="This week · In progress"
        totalLabel="Total"
        ariaLabel="Top models"
        legendAriaLabel="Toggle model series"
      />,
    )
    const stackedTitle = (captured.calls.at(-1)!.options.plugins as {
      tooltip: { callbacks: { title: (items: TooltipItem<'bar'>[]) => string | string[] } }
    }).tooltip.callbacks.title
    expect(stackedTitle([{ dataIndex: 0 } as TooltipItem<'bar'>])).toBe('2026-12-07 – 2026-12-13 UTC')
    expect(stackedTitle([{ dataIndex: 1 } as TooltipItem<'bar'>])).toEqual(expectedPartial)

    render(
      <>
        <ModelTokensBarChart
          series={{ starts, partial, values: [10, 20], rawValues: ['10', '20'], hasAnyData: true }}
          granularity="week"
          animationKey="detail:week:t1"
          visualKey="en"
          metricLabel="Tokens"
          inProgressLabel="This week · In progress"
          ariaLabel="Model tokens"
        />
        <ModelLatencyLineChart
          series={{ starts, partial, ttftValues: [100, 120], latencyValues: [500, 600], hasAnyData: true }}
          granularity="week"
          animationKey="detail:week:t1"
          visualKey="en"
          ttftLabel="TTFT"
          latencyLabel="Latency"
          inProgressLabel="This week · In progress"
          ariaLabel="Model latency"
          legendAriaLabel="Latency legend"
        />
        <ModelSuccessRateLineChart
          series={{ starts, partial, values: [99, 98], successRaw: ['99', '98'], requestRaw: ['100', '100'], hasAnyData: true }}
          granularity="week"
          animationKey="detail:week:t1"
          visualKey="en"
          metricLabel="Success"
          inProgressLabel="This week · In progress"
          ariaLabel="Model success rate"
        />
      </>,
    )

    const detailBarTitle = (captured.calls.at(-1)!.options.plugins as {
      tooltip: { callbacks: { title: (items: TooltipItem<'bar'>[]) => string | string[] } }
    }).tooltip.callbacks.title
    expect(detailBarTitle([{ dataIndex: 1 } as TooltipItem<'bar'>])).toEqual(expectedPartial)

    const detailLineTitles = captured.lineCalls.slice(-2).map((call) =>
      (call.options.plugins as {
        tooltip: { callbacks: { title: (items: TooltipItem<'line'>[]) => string | string[] } }
      }).tooltip.callbacks.title,
    )
    for (const getTitle of detailLineTitles) {
      expect(getTitle([{ dataIndex: 0 } as TooltipItem<'line'>])).toBe('2026-12-07 – 2026-12-13 UTC')
      expect(getTitle([{ dataIndex: 1 } as TooltipItem<'line'>])).toEqual(expectedPartial)
    }
  })

  it('repaints charts with dark theme colors via updateMode none when theme switches', () => {
    const metric: TokenProfileMetric = {
      key: 'cacheHitRate',
      color: '#06b6d4',
      kind: 'percent',
      boundedPercent: true,
      periodValue: 46.5,
      periodExactRaw: null,
      periodFormatted: '46.5%',
      values: [45, 48],
      bucketFormatted: ['45.0%', '48.0%'],
    }
    render(
      <TokenProfileChart
        starts={['2026-12-01', '2026-12-02']}
        partial={[false, true]}
        metric={metric}
        granularity="day"
        animationKey="profile:day:t1"
        visualKey="en"
        label="Cache hit"
        inProgressLabel="Today"
        ariaLabel="Cache hit trend"
      />,
    )

    const before = captured.lineCalls.at(-1)!
    expect(((before.data.datasets as Array<{ pointBackgroundColor: string[] }>)[0]).pointBackgroundColor[1]).toBe('#ffffff')

    act(() => setThemePreference('dark'))

    const after = captured.lineCalls.at(-1)!
    expect(after.updateMode).toBe('none')
    expect(((after.data.datasets as Array<{ pointBackgroundColor: string[] }>)[0]).pointBackgroundColor[1]).toBe('#111113')
    expect((after.options.scales as { x: { border: { color: string } } }).x.border.color).toBe('#242428')
  })

  it('routes interactive charts through the GPU external tooltip while skipping canvas hover redraws on cartesian charts', () => {
    const sampleData: TopModelsChartData = {
      starts: ['2026-12-01', '2026-12-02'],
      partial: [false, true],
      series: [
        { key: 'alpha', label: 'alpha', color: '#7c3aed', isOther: false, values: [10, 20], rawValues: ['10', '20'] },
      ],
      bucketTotalsRaw: ['10', '20'],
      bucketTotalsNumeric: [10, 20],
      hasAnyData: true,
    }

    render(
      <>
        <StackedBar
          chartData={sampleData}
          granularity="day"
          rankBy="tokens"
          valueMode="value"
          scaleMode="linear"
          animationKey="day:tokens:hover"
          visualKey="value:linear:en"
          inProgressLabel="Today"
          totalLabel="Total"
          ariaLabel="Top models"
          legendAriaLabel="Toggle model series"
        />
        <DonutChart
          slices={[
            { key: 'alpha', label: 'alpha', color: '#7c3aed', isOther: false, numericValue: 100, rawValue: '100', sharePercent: 100 },
          ]}
          rankBy="tokens"
          centerLabel="Total"
          centerValue="100"
          animationKey="day:tokens:hover"
          visualKey="en"
          ariaLabel="Period share"
        />
        <Sparkline
          labels={['12-01', '12-02']}
          values={[10, 20]}
          color="#7c3aed"
          animationKey="overview:t1"
          ariaLabel="KPI sparkline"
        />
      </>,
    )

    // 柱状图：启用外置浮层、关闭 canvas tooltip 与 hover.mode，并在 afterEvent 清除 args.changed 避免悬停整画布重绘。
    const barCall = captured.calls.at(-1)!
    const barTooltip = (barCall.options.plugins as { tooltip: { enabled: boolean; external?: unknown } }).tooltip
    expect(barTooltip.enabled).toBe(false)
    expect(barTooltip.external).toBe(insightsExternalTooltip)
    expect((barCall.options.hover as { mode: unknown }).mode).toBeNull()
    const barLifecycle = barCall.plugins.at(-1) as { afterEvent: (chart: unknown, args: { changed?: boolean }) => void }
    const barEventArgs = { changed: true }
    barLifecycle.afterEvent({}, barEventArgs)
    expect(barEventArgs.changed).toBe(false)

    // 环形图：同样启用外置浮层，但保留原生扇区 hoverOffset 外扩交互，不拦截 afterEvent。
    const donutCall = captured.doughnutCalls.at(-1)!
    const donutTooltip = (donutCall.options.plugins as { tooltip: { enabled: boolean; external?: unknown } }).tooltip
    expect(donutTooltip.enabled).toBe(false)
    expect(donutTooltip.external).toBe(insightsExternalTooltip)
    expect(donutCall.options.hover).toBeUndefined()
    const donutLifecycle = donutCall.plugins.at(-1) as { afterEvent: (chart: unknown, args: { changed?: boolean }) => void }
    const donutEventArgs = { changed: true }
    donutLifecycle.afterEvent({}, donutEventArgs)
    expect(donutEventArgs.changed).toBe(true)

    // KPI Sparkline 显式关闭 tooltip，不挂载外置浮层处理器。
    const sparkCall = captured.lineCalls.at(-1)!
    const sparkTooltip = (sparkCall.options.plugins as { tooltip: { enabled: boolean; external?: unknown } }).tooltip
    expect(sparkTooltip.enabled).toBe(false)
    expect(sparkTooltip.external).toBeUndefined()
  })

  it('parses tooltip labels and computes viewport-clamped placement with side hysteresis', () => {
    expect(parseTooltipRow([' vendor/model-beta:v1+test: 300.00 K'])).toEqual({
      label: 'vendor/model-beta:v1+test',
      value: '300.00 K',
    })
    expect(parseTooltipRow([' model-beta:', ' 50.0% ($1,234,567.89)'])).toEqual({
      label: 'model-beta',
      value: '50.0% ($1,234,567.89)',
    })
    expect(parseTooltipRow([' 1.00 M (60.0%)'])).toEqual({
      label: null,
      value: '1.00 M (60.0%)',
    })
    expect(parseTooltipRow(['合计：102.80 M'])).toEqual({
      label: '合计',
      value: '102.80 M',
    })

    const canvasRect = { left: 100, right: 800, top: 120, bottom: 460, width: 700, height: 340 }
    // 左侧柱子默认放右侧。
    const rightSide = computeTooltipPosition({
      anchorX: 300, anchorY: 280, tipWidth: 220, tipHeight: 160,
      canvasRect, viewportWidth: 1440, viewportHeight: 900,
      chartType: 'bar', caretX: 200, wasVisible: false, lastSide: 'right',
    })
    expect(rightSide.side).toBe('right')
    expect(rightSide.x).toBe(314)

    // 右侧柱子空间不足时翻转到左侧。
    const flippedLeft = computeTooltipPosition({
      anchorX: 700, anchorY: 280, tipWidth: 220, tipHeight: 160,
      canvasRect, viewportWidth: 1440, viewportHeight: 900,
      chartType: 'bar', caretX: 600, wasVisible: true, lastSide: 'right',
    })
    expect(flippedLeft.side).toBe('left')
    expect(flippedLeft.x).toBe(466)

    // 停留在左侧且右侧余量小于滞回阈值时保持左侧，避免相邻柱子左右跳动。
    const stickyLeft = computeTooltipPosition({
      anchorX: 560, anchorY: 280, tipWidth: 220, tipHeight: 160,
      canvasRect, viewportWidth: 1440, viewportHeight: 900,
      chartType: 'bar', caretX: 460, wasVisible: true, lastSide: 'left',
    })
    expect(stickyLeft.side).toBe('left')

    // 环形图左半扇区优先贴左、右半扇区优先贴右，避开中心汇总数值。
    const donutRect = { left: 900, right: 1120, top: 200, bottom: 420, width: 220, height: 220 }
    expect(computeTooltipPosition({
      anchorX: 940, anchorY: 310, tipWidth: 180, tipHeight: 64,
      canvasRect: donutRect, viewportWidth: 1440, viewportHeight: 900,
      chartType: 'doughnut', caretX: 40, wasVisible: false, lastSide: 'right',
    }).side).toBe('left')
    expect(computeTooltipPosition({
      anchorX: 1080, anchorY: 310, tipWidth: 180, tipHeight: 64,
      canvasRect: donutRect, viewportWidth: 1440, viewportHeight: 900,
      chartType: 'doughnut', caretX: 180, wasVisible: false, lastSide: 'right',
    }).side).toBe('right')
  })

  it('reuses pooled tooltip DOM nodes, mounts inside <dialog> top layer, enforces single active tooltip, and cleans up on destroy', () => {
    const wrapA = document.createElement('div')
    const canvasA = wrapA.appendChild(createStubCanvas())
    document.body.appendChild(wrapA)

    const dialog = document.createElement('dialog')
    const wrapB = document.createElement('div')
    const canvasB = wrapB.appendChild(createStubCanvas())
    dialog.appendChild(wrapB)
    document.body.appendChild(dialog)

    const chartA: ExternalTooltipChart = {
      canvas: canvasA,
      ctx: canvasA.getContext('2d'),
      config: { type: 'bar' },
      data: { labels: ['12-01', '12-02'] },
      chartArea: { left: 40, right: 380, top: 10, bottom: 210 },
      getActiveElements: () => [],
      setActiveElements: vi.fn(),
      draw: vi.fn(),
      tooltip: { getActiveElements: () => [], setActiveElements: vi.fn() },
    }
    const chartB: ExternalTooltipChart = {
      canvas: canvasB,
      ctx: canvasB.getContext('2d'),
      config: { type: 'line' },
      data: { labels: ['12-01', '12-02'] },
      chartArea: { left: 40, right: 380, top: 10, bottom: 210 },
      getActiveElements: () => [],
      setActiveElements: vi.fn(),
      draw: vi.fn(),
      tooltip: { getActiveElements: () => [], setActiveElements: vi.fn() },
    }

    try {
      // 首次显示：立即无过渡定位并挂载列高亮光带。
      insightsExternalTooltip({
        chart: chartA,
        tooltip: {
          opacity: 1,
          caretX: 120,
          caretY: 100,
          title: ['2026-12-01 UTC'],
          body: [{ before: [], lines: [' alpha: 100'], after: [] }],
          footer: ['Total: 100'],
          labelColors: [{ backgroundColor: '#7c3aed', borderColor: 'transparent' }],
          dataPoints: [{ element: { width: 20 } }],
          options: { displayColors: true },
        } as never,
      })

      const tipA = document.body.querySelector<HTMLDivElement>(':scope > .insights-chart-tooltip')!
      expect(tipA).toBeTruthy()
      expect(tipA.dataset.visible).toBe('true')
      expect(tipA.style.transition).toBe('none')
      expect(tipA.textContent).toContain('2026-12-01 UTC')
      expect(tipA.textContent).toContain('alpha')
      expect(tipA.textContent).toContain('Total')
      expect(wrapA.querySelector('.insights-chart-hover-band')).toHaveAttribute('data-visible', 'true')

      // 切换到下一柱：复用同一个行 DOM 节点并恢复 CSS 合成层平滑过渡。
      const firstRowEl = tipA.querySelector('.insights-chart-tooltip-row')
      insightsExternalTooltip({
        chart: chartA,
        tooltip: {
          opacity: 1,
          caretX: 220,
          caretY: 90,
          title: ['2026-12-02 UTC', 'Today · In progress'],
          body: [{ before: [], lines: [' beta: 250'], after: [] }],
          footer: ['Total: 250'],
          labelColors: [{ backgroundColor: 'rgba(6, 182, 212, 0.42)', borderColor: 'rgba(6, 182, 212, 0.92)' }],
          dataPoints: [{ element: { width: 20 } }],
          options: { displayColors: true },
        } as never,
      })
      expect(tipA.querySelector('.insights-chart-tooltip-row')).toBe(firstRowEl)
      expect(tipA.style.transition).toBe('')
      expect(tipA.textContent).toContain('Today · In progress')
      expect(tipA.textContent).toContain('beta')

      // 弹窗内图表（chartB）将浮层挂入 <dialog> 顶层，且自动收起上一张图（chartA）的浮层。
      insightsExternalTooltip({
        chart: chartB,
        tooltip: {
          opacity: 1,
          caretX: 160,
          caretY: 80,
          title: ['2026-12-02 UTC'],
          body: [{ before: [], lines: [' Cache Hit Rate: 45.0%'], after: [] }],
          footer: [],
          labelColors: [{ backgroundColor: '#ffffff', borderColor: '#06b6d4' }],
          dataPoints: [{ element: { x: 160, y: 80 } }],
          options: { displayColors: true },
        } as never,
      })
      expect(tipA.dataset.visible).toBe('false')
      const tipB = dialog.querySelector<HTMLDivElement>(':scope > .insights-chart-tooltip')!
      expect(tipB).toBeTruthy()
      expect(tipB.dataset.visible).toBe('true')
      expect(wrapB.querySelector('.insights-chart-hover-guide')).toHaveAttribute('data-visible', 'true')
      expect(wrapB.querySelectorAll('.insights-chart-hover-dot')).toHaveLength(1)

      // 悬停到无有效坐标的空桶（caretX/caretY 为 NaN）时收起浮层而非跳到画布中心。
      insightsExternalTooltip({
        chart: chartB,
        tooltip: {
          opacity: 1,
          caretX: Number.NaN,
          caretY: Number.NaN,
          title: ['2026-11-28 UTC'],
          body: [{ before: [], lines: [' Cache Hit Rate: —'], after: [] }],
          footer: [],
          labelColors: [],
          dataPoints: [],
          options: { displayColors: true },
        } as never,
      })
      expect(tipB.dataset.visible).toBe('false')

      // 重新打开后按 Escape 收起。
      insightsExternalTooltip({
        chart: chartB,
        tooltip: {
          opacity: 1,
          caretX: 160,
          caretY: 80,
          title: ['2026-12-02 UTC'],
          body: [{ before: [], lines: [' Cache Hit Rate: 45.0%'], after: [] }],
          footer: [],
          labelColors: [{ backgroundColor: '#06b6d4', borderColor: '#06b6d4' }],
          dataPoints: [{ element: { x: 160, y: 80 } }],
          options: { displayColors: true },
        } as never,
      })
      expect(tipB.dataset.visible).toBe('true')
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
      expect(tipB.dataset.visible).toBe('false')
    } finally {
      destroyExternalTooltip(chartA)
      destroyExternalTooltip(chartB)
      wrapA.remove()
      dialog.remove()
    }

    expect(document.querySelector('.insights-chart-tooltip')).toBeNull()
    expect(document.querySelector('.insights-chart-hover-band')).toBeNull()
    expect(document.querySelector('.insights-chart-hover-guide')).toBeNull()
  })
})
