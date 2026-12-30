import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionProvider } from '../../admin/SessionProvider'
import { setLocale } from '../../i18n'
import type {
  ColumnarMetrics,
  MetricsSummary,
  ModelDetailResponse,
  ModelsResponse,
  OverviewResponse,
} from '../api'
import { clearInsightsCache } from '../cache'

const chartMocks = vi.hoisted(() => ({
  barCalls: [] as Array<{ data: Record<string, unknown>; options: Record<string, unknown>; updateMode: unknown; ariaLabel?: string }>,
  comboCalls: [] as Array<{ data: Record<string, unknown>; options: Record<string, unknown>; updateMode: unknown; ariaLabel?: string }>,
  doughnutCalls: [] as Array<{ data: Record<string, unknown>; options: Record<string, unknown>; updateMode: unknown; ariaLabel?: string }>,
  lineCalls: [] as Array<{ data: Record<string, unknown>; options: Record<string, unknown>; updateMode: unknown; ariaLabel?: string }>,
}))

vi.mock('react-chartjs-2', () => ({
  Chart: (props: { data: Record<string, unknown>; options?: Record<string, unknown>; updateMode?: unknown; 'aria-label'?: string }) => {
    chartMocks.comboCalls.push({
      data: props.data,
      options: props.options ?? {},
      updateMode: props.updateMode,
      ariaLabel: props['aria-label'],
    })
    return <canvas data-testid="detail-mock-combo" aria-label={props['aria-label']} />
  },
  Bar: (props: { data: Record<string, unknown>; options?: Record<string, unknown>; updateMode?: unknown; 'aria-label'?: string }) => {
    chartMocks.barCalls.push({
      data: props.data,
      options: props.options ?? {},
      updateMode: props.updateMode,
      ariaLabel: props['aria-label'],
    })
    return <canvas data-testid="detail-mock-bar" aria-label={props['aria-label']} />
  },
  Doughnut: (props: { data: Record<string, unknown>; options?: Record<string, unknown>; updateMode?: unknown; 'aria-label'?: string }) => {
    chartMocks.doughnutCalls.push({
      data: props.data,
      options: props.options ?? {},
      updateMode: props.updateMode,
      ariaLabel: props['aria-label'],
    })
    return <canvas data-testid="detail-mock-donut" aria-label={props['aria-label']} />
  },
  Line: (props: { data: Record<string, unknown>; options?: Record<string, unknown>; updateMode?: unknown; 'aria-label'?: string }) => {
    chartMocks.lineCalls.push({
      data: props.data,
      options: props.options ?? {},
      updateMode: props.updateMode,
      ariaLabel: props['aria-label'],
    })
    return <canvas data-testid="detail-mock-line" aria-label={props['aria-label']} />
  },
}))

import InsightsApp from '../InsightsApp'
import { ModelDetailDialog } from '../sections/ModelDetailDialog'

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ETag: 'W/"model-detail-etag"' },
  })

function makeColumnar(len: number, overrides: Partial<ColumnarMetrics> = {}): ColumnarMetrics {
  const fill = (v: string | null = '0') => Array.from({ length: len }, () => v)
  return {
    total_tokens: fill('0'),
    input_tokens: fill('0'),
    output_tokens: fill('0'),
    cache_read_tokens: fill('0'),
    cache_write_tokens: fill('0'),
    reasoning_tokens: fill('0'),
    request_count: fill('0'),
    success_count: fill('0'),
    ttft_sum_ms: fill('0.000'),
    ttft_samples: fill('0'),
    latency_sum_ms: fill('0.000'),
    latency_samples: fill('0'),
    cost: fill('0.00'),
    ...overrides,
  }
}

function makeSummary(overrides: Partial<MetricsSummary> = {}): MetricsSummary {
  return {
    total_tokens: '0',
    input_tokens: '0',
    output_tokens: '0',
    cache_read_tokens: '0',
    cache_write_tokens: '0',
    reasoning_tokens: '0',
    request_count: '0',
    success_count: '0',
    ttft_sum_ms: '0.000',
    ttft_samples: '0',
    latency_sum_ms: '0.000',
    latency_samples: '0',
    ...overrides,
  }
}

function makeOverviewFixture(): OverviewResponse {
  return {
    generated_at: '2026-12-02T12:30:00Z',
    today: '2026-12-02',
    data_since: '2026-11-30',
    cost_basis: 'current_catalog',
    starts: ['2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02'],
    partial: [false, false, false, true],
    final: [true, true, false, false],
    days: {
      ...makeColumnar(4, {
        total_tokens: [null, '400000', '600000', '100000'],
        request_count: [null, '40', '60', '10'],
        success_count: [null, '39', '59', '10'],
        cost: [null, '40.00', '60.00', '10.00'],
      }),
      model_count: [null, '2', '2', '1'],
    },
  }
}

function makeModelsFixture(
  granularity: 'day' | 'week' = 'day',
  modelNames: readonly string[] = ['model-alpha', 'vendor/model-beta:v1+test'],
): ModelsResponse {
  const isWeek = granularity === 'week'
  const starts = isWeek
    ? ['2026-11-16', '2026-11-23', '2026-11-30']
    : ['2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02']
  const partial = isWeek ? [false, false, true] : [false, false, false, true]
  const finalFlags = isWeek ? [true, false, false] : [true, true, false, false]
  const len = starts.length

  return {
    generated_at: '2026-12-02T12:30:00Z',
    today: '2026-12-02',
    data_since: '2026-11-30',
    cost_basis: 'current_catalog',
    granularity,
    top: '10',
    rank_by: 'tokens',
    starts,
    partial,
    final: finalFlags,
    total: makeColumnar(len, {
      total_tokens: isWeek ? [null, '600000', '100000'] : [null, '400000', '600000', '100000'],
      input_tokens: isWeek ? [null, '400000', '60000'] : [null, '260000', '400000', '60000'],
      output_tokens: isWeek ? [null, '200000', '40000'] : [null, '140000', '200000', '40000'],
      cache_read_tokens: isWeek ? [null, '200000', '20000'] : [null, '120000', '200000', '20000'],
    }),
    series: modelNames.map((name) => ({
      model: name,
      ...makeColumnar(len, {
        total_tokens: isWeek ? [null, '300000', '50000'] : [null, '200000', '300000', '50000'],
      }),
    })),
    other: null,
    models: modelNames.map((name, idx) => ({
      model: name,
      current: makeSummary({
        total_tokens: idx === 0 ? '600000' : '300000',
        input_tokens: idx === 0 ? '400000' : '200000',
        output_tokens: idx === 0 ? '200000' : '100000',
        cache_read_tokens: idx === 0 ? '200000' : '50000',
        request_count: idx === 0 ? '50' : '25',
        success_count: idx === 0 ? '49' : '24',
        ttft_sum_ms: idx === 0 ? '10000.000' : '5000.000',
        ttft_samples: idx === 0 ? '50' : '25',
        latency_sum_ms: idx === 0 ? '50000.000' : '25000.000',
        latency_samples: idx === 0 ? '50' : '25',
      }),
      current_complete: isWeek ? null : makeSummary({ total_tokens: idx === 0 ? '550000' : '250000' }),
      previous: isWeek ? null : makeSummary({ total_tokens: '400000', request_count: '40' }),
      first_seen: '2026-11-30',
      cost: idx === 0 ? '60.00' : '30.00',
      cache_savings: idx === 0 ? '1.50' : null,
    })),
  }
}

function makeModelDetailFixture(
  model: string,
  granularity: 'day' | 'week' = 'day',
): ModelDetailResponse {
  const isWeek = granularity === 'week'
  const starts = isWeek
    ? ['2026-11-16', '2026-11-23', '2026-11-30']
    : ['2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02']
  const partial = isWeek ? [false, false, true] : [false, false, false, true]
  const finalFlags = isWeek ? [true, false, false] : [true, true, false, false]
  const len = starts.length

  return {
    generated_at: '2026-12-02T12:30:00Z',
    today: '2026-12-02',
    data_since: '2026-11-30',
    cost_basis: 'current_catalog',
    model,
    granularity,
    starts,
    partial,
    final: finalFlags,
    buckets: makeColumnar(len, {
      total_tokens: isWeek ? [null, '600000', '100000'] : [null, '240000', '360000', '60000'],
      input_tokens: isWeek ? [null, '400000', '60000'] : [null, '160000', '240000', '40000'],
      output_tokens: isWeek ? [null, '180000', '40000'] : [null, '70000', '110000', '20000'],
      cache_read_tokens: isWeek ? [null, '180000', '20000'] : [null, '80000', '120000', '10000'],
      cache_write_tokens: isWeek ? [null, '20000', '5000'] : [null, '10000', '20000', '5000'],
      reasoning_tokens: isWeek ? [null, '60000', '10000'] : [null, '20000', '40000', '5000'],
      request_count: isWeek ? [null, '50', '8'] : [null, '20', '30', '6'],
      success_count: isWeek ? [null, '49', '8'] : [null, '19', '30', '6'],
      ttft_sum_ms: isWeek ? [null, '10000.000', '1200.000'] : [null, '4000.000', '5400.000', '1200.000'],
      ttft_samples: isWeek ? [null, '50', '8'] : [null, '20', '30', '6'],
      latency_sum_ms: isWeek ? [null, '45000.000', '7200.000'] : [null, '20000.000', '27000.000', '6000.000'],
      latency_samples: isWeek ? [null, '50', '8'] : [null, '20', '30', '6'],
      cost: isWeek ? [null, '60.00', '10.00'] : [null, '24.00', '36.00', '6.00'],
    }),
    current: makeSummary({
      total_tokens: isWeek ? '700000' : '660000',
      input_tokens: isWeek ? '460000' : '440000',
      output_tokens: isWeek ? '220000' : '200000',
      cache_read_tokens: isWeek ? '200000' : '210000',
      cache_write_tokens: isWeek ? '25000' : '35000',
      reasoning_tokens: isWeek ? '70000' : '65000',
      request_count: isWeek ? '58' : '56',
      success_count: isWeek ? '57' : '55',
      ttft_sum_ms: isWeek ? '11200.000' : '10600.000',
      ttft_samples: isWeek ? '58' : '56',
      latency_sum_ms: isWeek ? '52200.000' : '53000.000',
      latency_samples: isWeek ? '58' : '56',
    }),
    current_complete: isWeek ? null : makeSummary({
      total_tokens: '600000',
      input_tokens: '400000',
      output_tokens: '180000',
      cache_read_tokens: '200000',
      cache_write_tokens: '30000',
      reasoning_tokens: '60000',
      request_count: '50',
      success_count: '49',
      ttft_sum_ms: '9400.000',
      ttft_samples: '50',
      latency_sum_ms: '47000.000',
      latency_samples: '50',
    }),
    previous: isWeek
      ? null
      : makeSummary({
        total_tokens: '400000',
        request_count: '40',
        success_count: '38',
        ttft_sum_ms: '8000.000',
        ttft_samples: '40',
        latency_sum_ms: '40000.000',
        latency_samples: '40',
      }),
    first_seen: '2026-11-30',
    cost: isWeek ? '70.00' : '66.00',
    cache_savings: '1.50',
  }
}

afterEach(() => {
  chartMocks.barCalls.length = 0
  chartMocks.comboCalls.length = 0
  chartMocks.doughnutCalls.length = 0
  chartMocks.lineCalls.length = 0
  clearInsightsCache()
  setLocale('en')
  vi.unstubAllGlobals()
})

describe('Insights ModelDetailDialog', () => {
  it('names the dialog after the model and shows its vendor once beside the logo', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(jsonResponse(makeModelDetailFixture('gpt-5.4', 'day')))))
    render(<ModelDetailDialog model="gpt-5.4" initialGranularity="day" onClose={vi.fn()} />)

    const dialog = screen.getByRole('dialog', { name: 'gpt-5.4' })
    await within(dialog).findByRole('region', { name: 'Model period KPIs' })
    expect(within(dialog).getByText('OpenAI')).toBeVisible()
    expect(within(dialog).getByAltText('')).toHaveAttribute('src', expect.stringContaining('/openai.svg'))
  })

  it('opens from a ranking row, moves focus into dialog, displays 6 KPIs with PoP deltas and 4 charts, and restores focus on Esc and close button', async () => {
    const detailRequests: string[] = []
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/v1/admin/session')) {
        return Promise.resolve(jsonResponse({ enabled: false, authenticated: false }))
      }
      if (url.includes('/v1/insights/overview')) {
        return Promise.resolve(jsonResponse(makeOverviewFixture()))
      }
      if (url.includes('/v1/insights/models/')) {
        detailRequests.push(url)
        const parsed = new URL(url, 'http://localhost')
        const modelName = decodeURIComponent(parsed.pathname.slice('/v1/insights/models/'.length))
        const gran = (parsed.searchParams.get('granularity') ?? 'day') as 'day' | 'week'
        return Promise.resolve(jsonResponse(makeModelDetailFixture(modelName, gran)))
      }
      if (url.includes('/v1/insights/models')) {
        const parsed = new URL(url, 'http://localhost')
        const gran = (parsed.searchParams.get('granularity') ?? 'day') as 'day' | 'week'
        return Promise.resolve(jsonResponse(makeModelsFixture(gran)))
      }
      return Promise.resolve(jsonResponse({}, 404))
    }))

    const user = userEvent.setup()
    render(
      <SessionProvider>
        <InsightsApp />
      </SessionProvider>,
    )

    const rankingTable = await screen.findByRole('table')
    const alphaBtn = within(rankingTable).getByRole('button', { name: 'Inspect model-alpha details' })
    await user.click(alphaBtn)

    const dialog = await screen.findByRole('dialog')
    expect(dialog).toBeVisible()
    expect(detailRequests).toEqual(['/v1/insights/models/model-alpha?granularity=day'])

    // 焦点自动进入弹窗关闭按钮。
    const closeBtn = within(dialog).getByRole('button', { name: 'Close model details' })
    expect(closeBtn).toHaveFocus()

    // 6 张 KPI 卡的数值含今天，环比仅比较完整日。
    const kpiRegion = await within(dialog).findByRole('region', { name: 'Model period KPIs' })
    expect(await within(kpiRegion).findByText('660.00 K')).toBeVisible()
    // 弹窗不再显示副标题与「首次出现」标签。
    expect(within(dialog).queryByText(/First seen/)).not.toBeInTheDocument()
    expect(dialog.querySelector('.insights-panel-sub')).toBeNull()
    expect(within(kpiRegion.querySelector('[data-detail-kpi="tokens"]') as HTMLElement).getByText('660.00 K')).toBeVisible()
    const tokensDetailDelta = kpiRegion.querySelector('[data-detail-kpi="tokens"] .insights-delta') as HTMLElement
    expect(tokensDetailDelta).toHaveTextContent('+50.0%')
    expect(tokensDetailDelta.textContent).not.toMatch(/[▲▼]/)
    expect(tokensDetailDelta.querySelector('svg.insights-delta-icon')).toHaveAttribute('data-trend-direction', 'up')
    expect(within(kpiRegion.querySelector('[data-detail-kpi="requests"]') as HTMLElement).getByText('56')).toBeVisible()
    expect(within(kpiRegion.querySelector('[data-detail-kpi="requests"]') as HTMLElement).getByText('+25.0%')).toBeVisible()
    expect(within(kpiRegion.querySelector('[data-detail-kpi="successRate"]') as HTMLElement).getByText('98.21%')).toBeVisible()
    expect(within(kpiRegion.querySelector('[data-detail-kpi="successRate"]') as HTMLElement).getByText('+3.00 pp')).toBeVisible()
    expect(within(kpiRegion.querySelector('[data-detail-kpi="ttft"]') as HTMLElement).getByText('189 ms')).toBeVisible()
    const ttftDetailDelta = kpiRegion.querySelector('[data-detail-kpi="ttft"] .insights-delta') as HTMLElement
    expect(ttftDetailDelta).toHaveTextContent('-6.0%')
    expect(ttftDetailDelta.textContent).not.toMatch(/[▲▼]/)
    expect(ttftDetailDelta.querySelector('svg.insights-delta-icon')).toHaveAttribute('data-trend-direction', 'down')
    expect(within(kpiRegion.querySelector('[data-detail-kpi="latency"]') as HTMLElement).getByText('946 ms')).toBeVisible()
    expect(within(kpiRegion.querySelector('[data-detail-kpi="latency"]') as HTMLElement).getByText('-6.0%')).toBeVisible()
    expect(within(kpiRegion.querySelector('[data-detail-kpi="cost"]') as HTMLElement).getByText('$66.00')).toBeVisible()
    // 与页面顶部 KPI 一致：Tokens、估算花费在最前。
    expect(
      Array.from(kpiRegion.querySelectorAll('[data-detail-kpi]')).map((el) => el.getAttribute('data-detail-kpi')),
    ).toEqual(['tokens', 'cost', 'requests', 'successRate', 'ttft', 'latency'])
    // 读屏摘要按指标 id 取值，不受 KPI 展示顺序影响。
    const srTexts = Array.from(dialog.querySelectorAll('.sr-only')).map((el) => el.textContent ?? '')
    expect(srTexts.some((text) => text.includes('189 ms') && text.includes('946 ms'))).toBe(true)
    expect(srTexts.some((text) => text.includes('98.21%'))).toBe(true)

    // 4 张图表 + 读屏摘要全部渲染。
    expect(within(dialog).getByLabelText('model-alpha tokens bar chart')).toBeVisible()
    expect(within(dialog).getByLabelText('model-alpha token composition doughnut chart')).toBeVisible()
    expect(within(dialog).getByLabelText('model-alpha TTFT and latency line chart')).toBeVisible()
    expect(within(dialog).getByLabelText('model-alpha success rate line chart')).toBeVisible()
    expect(within(dialog).getByText('Token trend bar chart for model-alpha. Period total 660.00 K.')).toBeInTheDocument()
    expect(within(dialog).getByText('Success rate line chart for model-alpha. Period success rate 98.21%.')).toBeInTheDocument()

    // 验证 Tokens 柱状图最后一桶半透明。
    const detailBarCall = chartMocks.barCalls.find((c) => c.ariaLabel === 'model-alpha tokens bar chart')!
    const detailBarBg = (detailBarCall.data.datasets as Array<{ backgroundColor: string[] }>)[0].backgroundColor
    expect(detailBarBg[2]).toContain('0.88')
    expect(detailBarBg[3]).toContain('0.42')

    // 按 Esc 关闭，焦点回到 model-alpha 排行表行按钮。
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(alphaBtn).toHaveFocus()

    // 点击含特殊字符模型行的非按钮单元格打开弹窗，验证 URL 编码与关闭按钮焦点返回。
    const rows = within(rankingTable).getAllByRole('row').slice(1)
    const betaRow = rows.find((r) => r.textContent?.includes('vendor/model-beta:v1+test'))!
    const betaBtn = within(betaRow).getByRole('button', { name: 'Inspect vendor/model-beta:v1+test details' })
    await user.click(within(betaRow).getAllByRole('cell')[2])

    const betaDialog = await screen.findByRole('dialog')
    expect(detailRequests).toContain('/v1/insights/models/vendor%2Fmodel-beta%3Av1%2Btest?granularity=day')
    await user.click(within(betaDialog).getByRole('button', { name: 'Close model details' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(betaBtn).toHaveFocus()
  })

  it('refetches only the detail on dialog granularity switch, keeps the page view, reuses memory cache within 60s, and stops fetching after close', async () => {
    const detailRequests: string[] = []
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/v1/admin/session')) {
        return Promise.resolve(jsonResponse({ enabled: false, authenticated: false }))
      }
      if (url.includes('/v1/insights/overview')) {
        return Promise.resolve(jsonResponse(makeOverviewFixture()))
      }
      if (url.includes('/v1/insights/models/')) {
        detailRequests.push(url)
        const parsed = new URL(url, 'http://localhost')
        const modelName = decodeURIComponent(parsed.pathname.slice('/v1/insights/models/'.length))
        const gran = (parsed.searchParams.get('granularity') ?? 'day') as 'day' | 'week'
        return Promise.resolve(jsonResponse(makeModelDetailFixture(modelName, gran)))
      }
      if (url.includes('/v1/insights/models')) {
        const parsed = new URL(url, 'http://localhost')
        const gran = (parsed.searchParams.get('granularity') ?? 'day') as 'day' | 'week'
        return Promise.resolve(jsonResponse(makeModelsFixture(gran)))
      }
      return Promise.resolve(jsonResponse({}, 404))
    }))

    const user = userEvent.setup()
    render(
      <SessionProvider>
        <InsightsApp />
      </SessionProvider>,
    )

    const rankingTable = await screen.findByRole('table')
    await user.click(within(rankingTable).getByRole('button', { name: 'Inspect model-alpha details' }))
    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText('+50.0%')).toBeVisible()
    expect(detailRequests).toEqual(['/v1/insights/models/model-alpha?granularity=day'])

    // 弹窗打开期间切换粒度（day -> week）只重新请求单模型详情，week 不显示 previous 环比。
    await user.click(within(dialog).getByRole('button', { name: '52 Weeks' }))
    await waitFor(() => {
      expect(detailRequests).toEqual([
        '/v1/insights/models/model-alpha?granularity=day',
        '/v1/insights/models/model-alpha?granularity=week',
      ])
    })
    await waitFor(() => {
      expect(within(dialog).queryByText('+50.0%')).not.toBeInTheDocument()
    })
    // 弹窗粒度独立于页面：页面仍停留在「30 Days」。
    const pageGranularityGroup = document.querySelector('.insights-granularity-control') as HTMLElement
    expect(within(pageGranularityGroup).getByRole('button', { name: '30 Days' })).toHaveAttribute('aria-pressed', 'true')
    expect(within(pageGranularityGroup).getByRole('button', { name: '52 Weeks' })).toHaveAttribute('aria-pressed', 'false')

    // 60s 内切回 30 Days 命中内存缓存，零新增请求。
    await user.click(within(dialog).getByRole('button', { name: '30 Days' }))
    expect(await within(dialog).findByText('+50.0%')).toBeVisible()
    expect(detailRequests).toHaveLength(2)

    // 关闭弹窗后再切换页面粒度，不再发起任何单模型详情请求。
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: '52 Weeks' }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '52 Weeks' })).toHaveAttribute('aria-pressed', 'true')
    })
    expect(detailRequests).toHaveLength(2)
  })

  it('renders an explicit empty state on 404 without crashing', async () => {
    vi.stubGlobal('fetch', vi.fn(() =>
      Promise.resolve(jsonResponse({ error: { code: 'model_not_found', message: 'not found' } }, 404)),
    ))

    const onClose = vi.fn()
    render(
      <ModelDetailDialog
        model="model-missing"
        initialGranularity="day"
        onClose={onClose}
      />,
    )

    const dialog = screen.getByRole('dialog')
    expect(await within(dialog).findByRole('heading', { name: 'Model not found' })).toBeVisible()
    expect(within(dialog).getByText('Other')).toBeVisible()
    expect(within(dialog).getByAltText('')).toHaveAttribute('src', expect.stringContaining('/other.svg'))
    expect(within(dialog).getByText('No Insights records exist for “model-missing”.')).toBeVisible()
    // 404 作为明确空态而非报错弹窗。
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument()

    // 中文文案同样正确展示。
    setLocale('zh')
    expect(await within(dialog).findByRole('heading', { name: '未找到该模型' })).toBeVisible()
    expect(within(dialog).getByText('其他厂商')).toBeVisible()
    expect(within(dialog).getByText('洞察数据中未找到模型“model-missing”。')).toBeVisible()
  })

  it('does not fetch model detail while page is hidden (active=false) and disables chart animation under reduced motion', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse(makeModelDetailFixture('model-alpha', 'day'))))
    vi.stubGlobal('fetch', fetchMock)
    vi.stubGlobal('matchMedia', vi.fn(() => ({
      matches: true,
      media: '(prefers-reduced-motion: reduce)',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })))

    const { rerender } = render(
      <ModelDetailDialog
        model="model-alpha"
        initialGranularity="day"
        active={false}
        onClose={vi.fn()}
      />,
    )

    await new Promise((resolve) => window.setTimeout(resolve, 40))
    expect(fetchMock).not.toHaveBeenCalled()

    // 激活后正常请求，且减少动画模式下所有图表关闭动画（animation: false, updateMode: 'none'）。
    rerender(
      <ModelDetailDialog
        model="model-alpha"
        initialGranularity="day"
        active={true}
        onClose={vi.fn()}
      />,
    )
    expect(await screen.findByLabelText('model-alpha tokens bar chart')).toBeVisible()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    const barCall = chartMocks.barCalls.at(-1)!
    const donutCall = chartMocks.doughnutCalls.at(-1)!
    const lineCall = chartMocks.lineCalls.at(-1)!
    expect(barCall.options.animation).toBe(false)
    expect(barCall.updateMode).toBe('none')
    expect(donutCall.options.animation).toBe(false)
    expect(donutCall.updateMode).toBe('none')
    expect(lineCall.options.animation).toBe(false)
    expect(lineCall.updateMode).toBe('none')
  })

  it('keeps the page view when switching granularity inside the dialog and returns focus to the opened row', async () => {
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/v1/admin/session')) {
        return Promise.resolve(jsonResponse({ enabled: false, authenticated: false }))
      }
      if (url.includes('/v1/insights/overview')) {
        return Promise.resolve(jsonResponse(makeOverviewFixture()))
      }
      if (url.includes('/v1/insights/models/')) {
        const parsed = new URL(url, 'http://localhost')
        const modelName = decodeURIComponent(parsed.pathname.slice('/v1/insights/models/'.length))
        const gran = (parsed.searchParams.get('granularity') ?? 'day') as 'day' | 'week'
        return Promise.resolve(jsonResponse(makeModelDetailFixture(modelName, gran)))
      }
      if (url.includes('/v1/insights/models')) {
        const parsed = new URL(url, 'http://localhost')
        const gran = (parsed.searchParams.get('granularity') ?? 'day') as 'day' | 'week'
        // model-legacy 仅出现在「52 周」视图中，切回「30 天」后排行表不再有该行。
        const names = gran === 'week' ? ['model-alpha', 'model-legacy'] : ['model-alpha']
        return Promise.resolve(jsonResponse(makeModelsFixture(gran, names)))
      }
      return Promise.resolve(jsonResponse({}, 404))
    }))

    const user = userEvent.setup()
    render(
      <SessionProvider>
        <InsightsApp />
      </SessionProvider>,
    )

    // 先切到「52 Weeks」，打开仅在周视图存在的 model-legacy 弹窗。
    await screen.findByRole('table')
    await user.click(screen.getByRole('button', { name: '52 Weeks' }))
    const legacyBtn = await screen.findByRole('button', { name: 'Inspect model-legacy details' })
    await user.click(legacyBtn)

    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByRole('region', { name: 'Model period KPIs' })).toBeVisible()

    // 在弹窗内切到「30 Days」：页面仍是「52 Weeks」，model-legacy 行仍在排行表中。
    await user.click(within(dialog).getByRole('button', { name: '30 Days' }))
    const pageGranularityGroup = document.querySelector('.insights-granularity-control') as HTMLElement
    expect(within(pageGranularityGroup).getByRole('button', { name: '52 Weeks' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Inspect model-legacy details' })).toBe(legacyBtn)

    // 按 Esc 关闭弹窗，焦点回到 model-legacy 行。
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(legacyBtn).toHaveFocus()
  })

  it('keeps the dialog highlight on a failed detail switch without touching the page and retries on the same button', async () => {
    let weekDetailAttempts = 0
    let weekModelsCalls = 0
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/v1/admin/session')) {
        return Promise.resolve(jsonResponse({ enabled: false, authenticated: false }))
      }
      if (url.includes('/v1/insights/overview')) {
        return Promise.resolve(jsonResponse(makeOverviewFixture()))
      }
      if (url.includes('/v1/insights/models/')) {
        const parsed = new URL(url, 'http://localhost')
        const modelName = decodeURIComponent(parsed.pathname.slice('/v1/insights/models/'.length))
        const gran = (parsed.searchParams.get('granularity') ?? 'day') as 'day' | 'week'
        if (gran === 'week') {
          weekDetailAttempts += 1
          if (weekDetailAttempts === 1) {
            return Promise.resolve(jsonResponse({ error: { code: 'unavailable', message: 'busy' } }, 503))
          }
        }
        return Promise.resolve(jsonResponse(makeModelDetailFixture(modelName, gran)))
      }
      if (url.includes('/v1/insights/models')) {
        const parsed = new URL(url, 'http://localhost')
        const gran = (parsed.searchParams.get('granularity') ?? 'day') as 'day' | 'week'
        if (gran === 'week') weekModelsCalls += 1
        return Promise.resolve(jsonResponse(makeModelsFixture(gran)))
      }
      return Promise.resolve(jsonResponse({}, 404))
    }))

    const user = userEvent.setup()
    render(
      <SessionProvider>
        <InsightsApp />
      </SessionProvider>,
    )

    const rankingTable = await screen.findByRole('table')
    await user.click(within(rankingTable).getByRole('button', { name: 'Inspect model-alpha details' }))
    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText('+50.0%')).toBeVisible()

    // 在弹窗内从 30 Days 切到 52 Weeks：详情接口首次返回 503。
    const dialog52wBtn = within(dialog).getByRole('button', { name: '52 Weeks' })
    const dialog30dBtn = within(dialog).getByRole('button', { name: '30 Days' })
    await user.click(dialog52wBtn)

    expect(await within(dialog).findByRole('alert')).toBeVisible()
    expect(weekDetailAttempts).toBe(1)

    // 弹窗保持高亮「52 Weeks」；页面不受弹窗切换影响，仍停留在「30 Days」。
    const pageGranularityGroup = document.querySelector('.insights-granularity-control') as HTMLElement
    expect(within(pageGranularityGroup).getByRole('button', { name: '30 Days' })).toHaveAttribute('aria-pressed', 'true')
    expect(dialog52wBtn).toHaveAttribute('aria-pressed', 'true')
    expect(dialog30dBtn).toHaveAttribute('aria-pressed', 'false')

    // 再次点击弹窗内失败的「52 Weeks」按钮，直接重试详情请求并恢复成功状态。
    const modelsCallsBeforeRetry = weekModelsCalls
    await user.click(dialog52wBtn)
    await waitFor(() => {
      expect(weekDetailAttempts).toBe(2)
    })
    expect(await within(dialog).findByRole('region', { name: 'Model period KPIs' })).toBeVisible()
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument()
    expect(weekModelsCalls).toBe(modelsCallsBeforeRetry)
  })

  it('restores focus to expanded rows beyond top 10 and falls back to the page granularity button when the row folds away', async () => {
    const names = Array.from({ length: 15 }, (_, idx) => `model-${String(idx + 1).padStart(2, '0')}`)

    const makeRankedList = (granularity: 'day' | 'week'): ModelsResponse => {
      // day 视图中 model-01 排第 1；week 视图中倒序，model-01 仍在列表内但排第 15（收起态被折叠）。
      const ordered = granularity === 'day' ? names : [...names].reverse()
      const base = makeModelsFixture(granularity, ordered)
      return {
        ...base,
        models: ordered.map((name, idx) => ({
          ...base.models[idx],
          model: name,
          current: makeSummary({
            total_tokens: String((ordered.length - idx) * 100_000),
            input_tokens: String((ordered.length - idx) * 60_000),
            output_tokens: String((ordered.length - idx) * 40_000),
            request_count: String((ordered.length - idx) * 10),
            success_count: String((ordered.length - idx) * 10),
          }),
        })),
      }
    }

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/v1/admin/session')) {
        return Promise.resolve(jsonResponse({ enabled: false, authenticated: false }))
      }
      if (url.includes('/v1/insights/overview')) {
        return Promise.resolve(jsonResponse(makeOverviewFixture()))
      }
      if (url.includes('/v1/insights/models/')) {
        const parsed = new URL(url, 'http://localhost')
        const modelName = decodeURIComponent(parsed.pathname.slice('/v1/insights/models/'.length))
        const gran = (parsed.searchParams.get('granularity') ?? 'day') as 'day' | 'week'
        return Promise.resolve(jsonResponse(makeModelDetailFixture(modelName, gran)))
      }
      if (url.includes('/v1/insights/models')) {
        const parsed = new URL(url, 'http://localhost')
        const gran = (parsed.searchParams.get('granularity') ?? 'day') as 'day' | 'week'
        return Promise.resolve(jsonResponse(makeRankedList(gran)))
      }
      return Promise.resolve(jsonResponse({}, 404))
    }))

    const user = userEvent.setup()
    render(
      <SessionProvider>
        <InsightsApp />
      </SessionProvider>,
    )

    const rankingTable = await screen.findByRole('table')
    const rankingCard = rankingTable.closest('.insights-ranking-card') as HTMLElement
    expect(within(rankingCard).getByText('15 models')).toBeVisible()

    // 展开排行表后点击第 15 行的 model-15，关闭弹窗后焦点回到该行按钮。
    await user.click(within(rankingCard).getByRole('button', { name: 'Show all 15 models' }))
    const expandedRowBtn = within(rankingTable).getByRole('button', { name: 'Inspect model-15 details' })
    await user.click(expandedRowBtn)
    expect(await screen.findByRole('dialog')).toBeVisible()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(expandedRowBtn).toHaveFocus()

    // 再次打开 model-15，弹窗打开期间排行表被收起（模拟列表刷新使原行不在可见范围），
    // 关闭弹窗后焦点回退到页面当前选中的粒度按钮（30 Days），而不是落到 body。
    await user.click(expandedRowBtn)
    expect(await screen.findByRole('dialog')).toBeVisible()
    fireEvent.click(within(rankingCard).getByRole('button', { name: 'Show top 10' }))
    await waitFor(() => {
      expect(within(rankingTable).queryByRole('button', { name: 'Inspect model-15 details' })).not.toBeInTheDocument()
    })
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    const pageGranularityGroup = document.querySelector('.insights-granularity-control') as HTMLElement
    const page30dBtn = within(pageGranularityGroup).getByRole('button', { name: '30 Days' })
    expect(page30dBtn).toHaveAttribute('aria-pressed', 'true')
    expect(page30dBtn).toHaveFocus()
  })

  it('displays <0.1% in both legend and tooltip when a composition segment is below 0.1%', async () => {
    const baseDetail = makeModelDetailFixture('model-alpha', 'day')
    const tinyReasoningDetail: ModelDetailResponse = {
      ...baseDetail,
      current: makeSummary({
        total_tokens: '600000',
        input_tokens: '400000',
        cache_read_tokens: '200000',
        cache_write_tokens: '0',
        output_tokens: '200000',
        reasoning_tokens: '24',
        request_count: '50',
        success_count: '50',
      }),
    }

    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(jsonResponse(tinyReasoningDetail))))

    render(
      <ModelDetailDialog
        model="model-alpha"
        initialGranularity="day"
        onClose={() => {}}
      />,
    )

    const dialog = await screen.findByRole('dialog')
    const compHeading = await within(dialog).findByRole('heading', { name: 'Token Composition' })
    const compCard = compHeading.closest('.insights-model-chart-card') as HTMLElement
    const legendItems = await within(compCard).findAllByRole('listitem')
    const reasoningItem = legendItems.find((item) => item.textContent?.includes('Reasoning'))
    expect(reasoningItem).toBeDefined()
    expect(reasoningItem!.textContent).toContain('<0.1%')
    expect(reasoningItem!.textContent).not.toContain('0.0%')

    const donutCall = chartMocks.doughnutCalls.at(-1)!
    const labels = (donutCall.data.labels as string[]) ?? []
    const reasoningIdx = labels.indexOf('Reasoning')
    expect(reasoningIdx).toBeGreaterThanOrEqual(0)
    const labelCb = (
      donutCall.options.plugins as {
        tooltip: { callbacks: { label: (item: { dataIndex: number }) => string } }
      }
    ).tooltip.callbacks.label
    expect(labelCb({ dataIndex: reasoningIdx })).toContain('(<0.1%)')
  })
})
