import { render } from '@testing-library/react'
import { Chart as ChartJS } from 'chart.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ensureInsightsChartsRegistered } from '../charts/registry'
import { computeLogAxisMin, formatAxisNumber, formatBucketTitle } from '../charts/theme'

const captured = vi.hoisted(() => ({
  calls: [] as Array<{ options: Record<string, unknown>; updateMode: unknown; plugins: unknown[] }>,
}))

vi.mock('react-chartjs-2', () => ({
  Bar: (props: { options?: Record<string, unknown>; updateMode?: unknown; plugins?: unknown[] }) => {
    captured.calls.push({
      options: props.options ?? {},
      updateMode: props.updateMode,
      plugins: props.plugins ?? [],
    })
    return <canvas data-testid="mock-bar" />
  },
  Line: () => <canvas data-testid="mock-line" />,
  Doughnut: () => <canvas data-testid="mock-doughnut" />,
}))

import { InsightsBar } from '../charts/lifecycle'

afterEach(() => {
  captured.calls.length = 0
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
    expect(formatAxisNumber(0.1, 'tokens', false)).toBe('0.1')
    expect(formatAxisNumber(250, 'cost', false)).toBe('$250')
    expect(formatAxisNumber(0.25, 'cost', false)).toBe('$0.25')
    expect(formatAxisNumber(50, 'tokens', true)).toBe('50%')
    expect(formatBucketTitle('2026-12-01', 'day')).toBe('2026-12-01 UTC')
    expect(formatBucketTitle('2026-11-30', 'week')).toBe('2026-11-30 – 2026-12-06 UTC')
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
    plugin.beforeDatasetsUpdate(fakeChart, { mode: 'resize' })
    expect(fakeChart.reset).not.toHaveBeenCalled()

    rerender(<InsightsBar data={data} animationKey="week:requests:t3" visualKey="percent:linear:en" />)
    plugin.beforeDatasetsUpdate(fakeChart, { mode: 'default' })
    expect(fakeChart.stop).toHaveBeenCalledTimes(1)
    expect(fakeChart.reset).toHaveBeenCalledTimes(1)

    // 同一 animationKey 再次更新不会重复重置。
    plugin.beforeDatasetsUpdate(fakeChart, { mode: 'default' })
    expect(fakeChart.reset).toHaveBeenCalledTimes(1)

    // 减少动画模式下完全关闭动画。
    reduced = true
    rerender(<InsightsBar data={data} animationKey="week:cost:t4" visualKey="value:log:en" />)
    const reducedCall = captured.calls.at(-1)!
    expect(reducedCall.options.animation).toBe(false)
    expect(reducedCall.updateMode).toBe('none')
  })
})
