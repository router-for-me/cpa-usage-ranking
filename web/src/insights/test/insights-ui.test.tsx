import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionProvider } from '../../admin/SessionProvider'
import { setLocale } from '../../i18n'
import type { ColumnarMetrics, MetricsSummary, ModelDetailResponse, ModelsResponse, OverviewResponse } from '../api'
import { clearInsightsCache, joinInFlightInsights, modelsCacheKey } from '../cache'
import { KpiSection } from '../sections/KpiSection'
import { ModelRankingSection } from '../sections/ModelRankingSection'
import { PeriodShareSection } from '../sections/PeriodShareSection'
import { TokenProfileSection } from '../sections/TokenProfileSection'

const chartMocks = vi.hoisted(() => ({
  barCalls: [] as Array<{ data: Record<string, unknown>; options: Record<string, unknown>; updateMode: unknown }>,
  comboCalls: [] as Array<{ data: Record<string, unknown>; options: Record<string, unknown>; updateMode: unknown }>,
  doughnutCalls: [] as Array<{ data: Record<string, unknown>; options: Record<string, unknown>; updateMode: unknown }>,
  lineCalls: [] as Array<{ data: Record<string, unknown>; options: Record<string, unknown>; updateMode: unknown; ariaLabel?: string }>,
}))

vi.mock('react-chartjs-2', () => ({
  Chart: (props: { data: Record<string, unknown>; options?: Record<string, unknown>; updateMode?: unknown; 'aria-label'?: string }) => {
    chartMocks.comboCalls.push({
      data: props.data,
      options: props.options ?? {},
      updateMode: props.updateMode,
    })
    return <canvas data-testid="insights-combo-canvas" aria-label={props['aria-label']} />
  },
  Bar: (props: { data: Record<string, unknown>; options?: Record<string, unknown>; updateMode?: unknown; 'aria-label'?: string }) => {
    chartMocks.barCalls.push({
      data: props.data,
      options: props.options ?? {},
      updateMode: props.updateMode,
    })
    return <canvas data-testid="insights-bar-canvas" aria-label={props['aria-label']} />
  },
  Doughnut: (props: { data: Record<string, unknown>; options?: Record<string, unknown>; updateMode?: unknown; 'aria-label'?: string }) => {
    chartMocks.doughnutCalls.push({
      data: props.data,
      options: props.options ?? {},
      updateMode: props.updateMode,
    })
    return <canvas data-testid="insights-donut-canvas" aria-label={props['aria-label']} />
  },
  Line: (props: { data: Record<string, unknown>; options?: Record<string, unknown>; updateMode?: unknown; 'aria-label'?: string }) => {
    chartMocks.lineCalls.push({
      data: props.data,
      options: props.options ?? {},
      updateMode: props.updateMode,
      ariaLabel: props['aria-label'],
    })
    return <canvas data-testid="insights-sparkline-canvas" aria-label={props['aria-label']} />
  },
}))

import InsightsApp from '../InsightsApp'

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ETag: 'W/"test-etag"' },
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
        // 含 > 2^53 的整数计数，验证 BigInt 展示不丢精度。
        total_tokens: [null, '9007199254740993', '18014398509481986', '350000'],
        request_count: [null, '100', '150', '25'],
        success_count: [null, '98', '149', '25'],
        cost: [null, '20.00', '30.00', '4.25'],
      }),
      model_count: [null, '10', '12', '4'],
    },
  }
}

function makeModelsFixture(
  granularity: 'day' | 'week' = 'day',
  rankBy: 'tokens' | 'requests' | 'cost' = 'tokens',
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
    rank_by: rankBy,
    starts,
    partial,
    final: finalFlags,
    total: makeColumnar(len, {
      total_tokens: isWeek ? [null, '900000', '100000'] : [null, '300000', '600000', '100000'],
      input_tokens: isWeek ? [null, '630000', '70000'] : [null, '210000', '420000', '70000'],
      output_tokens: isWeek ? [null, '270000', '30000'] : [null, '90000', '180000', '30000'],
      cache_read_tokens: isWeek ? [null, '259000', '21000'] : [null, '91000', '168000', '21000'],
      cache_write_tokens: isWeek ? [null, '63000', '7000'] : [null, '21000', '42000', '7000'],
      reasoning_tokens: isWeek ? [null, '90000', '10000'] : [null, '30000', '60000', '10000'],
      request_count: isWeek ? [null, '90', '10'] : [null, '30', '60', '10'],
      cost: isWeek ? [null, '90.00', '10.00'] : [null, '30.00', '60.00', '10.00'],
    }),
    series: [
      {
        model: 'model-alpha',
        ...makeColumnar(len, {
          total_tokens: isWeek ? [null, '540000', '60000'] : [null, '180000', '360000', '60000'],
          request_count: isWeek ? [null, '44', '6'] : [null, '14', '30', '6'],
          cost: isWeek ? [null, '54.00', '6.00'] : [null, '18.00', '36.00', '6.00'],
        }),
      },
      {
        model: 'model-beta',
        ...makeColumnar(len, {
          total_tokens: isWeek ? [null, '260000', '40000'] : [null, '80000', '180000', '40000'],
          request_count: isWeek ? [null, '36', '4'] : [null, '11', '25', '4'],
          cost: isWeek ? [null, '26.00', '4.00'] : [null, '8.00', '18.00', '4.00'],
        }),
      },
    ],
    other: makeColumnar(len, {
      total_tokens: isWeek ? [null, '100000', '0'] : [null, '40000', '60000', '0'],
      request_count: isWeek ? [null, '10', '0'] : [null, '5', '5', '0'],
      cost: isWeek ? [null, '10.00', '0.00'] : [null, '4.00', '6.00', '0.00'],
    }),
    models: [
      {
        model: 'model-alpha',
        current: makeSummary({
          total_tokens: '600000',
          input_tokens: '400000',
          output_tokens: '200000',
          cache_read_tokens: '200000',
          reasoning_tokens: '60000',
          request_count: '50',
          success_count: '49',
          ttft_sum_ms: '10000.000',
          ttft_samples: '50',
          latency_sum_ms: '50000.000',
          latency_samples: '50',
        }),
        current_complete: isWeek ? null : makeSummary({ total_tokens: '540000', request_count: '44' }),
        previous: isWeek ? null : makeSummary({ total_tokens: '360000', request_count: '40' }),
        first_seen: '2026-11-30',
        cost: '60.00',
        cache_savings: '1.50',
      },
      {
        model: 'model-beta',
        current: makeSummary({
          total_tokens: '300000',
          input_tokens: '220000',
          output_tokens: '80000',
          cache_read_tokens: '80000',
          reasoning_tokens: '30000',
          request_count: '40',
          success_count: '38',
          ttft_sum_ms: '4000.000',
          ttft_samples: '40',
          latency_sum_ms: '24000.000',
          latency_samples: '40',
        }),
        current_complete: null,
        previous: null,
        first_seen: '2026-11-30',
        cost: '30.00',
        cache_savings: null,
      },
      {
        model: 'model-gamma',
        current: makeSummary({
          total_tokens: '100000',
          input_tokens: '80000',
          output_tokens: '20000',
          cache_read_tokens: '0',
          reasoning_tokens: '10000',
          request_count: '10',
          success_count: '10',
          ttft_sum_ms: '1500.000',
          ttft_samples: '10',
          latency_sum_ms: '8000.000',
          latency_samples: '10',
        }),
        current_complete: isWeek ? null : makeSummary({ total_tokens: '100000', request_count: '10' }),
        previous: isWeek ? null : makeSummary({ total_tokens: '200000', request_count: '20' }),
        first_seen: '2026-11-30',
        cost: null,
        cache_savings: null,
      },
    ],
  }
}

function makeRankedModelsFixture(
  count: number,
  granularity: 'day' | 'week' = 'day',
): ModelsResponse {
  const base = makeModelsFixture(granularity, 'tokens')
  // model-01..model-NN：tokens 从高到低递减，TTFT 反向递减（编号越大 TTFT 越低），便于验证收起态切换排序。
  const models = Array.from({ length: count }, (_, idx) => {
    const rank = idx + 1
    const name = `model-${String(rank).padStart(2, '0')}`
    const weight = count - idx
    return {
      model: name,
      current: makeSummary({
        total_tokens: String(weight * 100_000),
        input_tokens: String(weight * 60_000),
        output_tokens: String(weight * 40_000),
        cache_read_tokens: String(weight * 10_000),
        request_count: String(weight * 10),
        success_count: String(weight * 10),
        ttft_sum_ms: `${(weight * 100).toFixed(3)}`,
        ttft_samples: '1',
        latency_sum_ms: `${(weight * 500).toFixed(3)}`,
        latency_samples: '1',
      }),
      current_complete: granularity === 'week' ? null : makeSummary({ total_tokens: String(weight * 90_000) }),
      previous: granularity === 'week' ? null : makeSummary({ total_tokens: String(weight * 80_000) }),
      first_seen: '2026-11-30',
      cost: (weight * 5).toFixed(2),
      cache_savings: null,
    }
  })
  return {
    ...base,
    models,
  }
}

function rankingCell(row: HTMLElement, heading: string) {
  const header = within(row.closest('table')!).getByRole('columnheader', { name: heading })
  return (row as HTMLTableRowElement).cells[(header as HTMLTableCellElement).cellIndex]
}

function renderInsights(props: { active?: boolean; onSelectModel?: (model: string) => void } = {}) {
  return render(
    <SessionProvider>
      <InsightsApp {...props} />
    </SessionProvider>,
  )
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

describe('InsightsApp sections, interactions, caching and accessibility', () => {
  it('shows one vendor across distinct series and top savers without branding the aggregate', async () => {
    const fixture = makeModelsFixture('day')
    fixture.models[0].model = fixture.series[0].model = 'gpt-5.4'
    fixture.models[1].model = fixture.series[1].model = 'codex-mini'
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/v1/admin/session')) return Promise.resolve(jsonResponse({ enabled: false, authenticated: false }))
      return Promise.resolve(jsonResponse(url.includes('/overview') ? makeOverviewFixture() : fixture))
    }))
    const user = userEvent.setup()
    renderInsights()

    const legend = await screen.findByRole('group', { name: 'Toggle model series' })
    const first = within(legend).getByRole('button', { name: 'gpt-5.4' })
    const second = within(legend).getByRole('button', { name: 'codex-mini' })
    for (const item of [first, second]) {
      expect(item).toHaveAttribute('aria-description', 'OpenAI')
      expect(within(item).getByAltText('')).toHaveAttribute('src', expect.stringContaining('/openai.svg'))
    }
    expect(first.querySelector('.insights-color-dot')).toHaveStyle({ backgroundColor: '#7c3aed' })
    expect(second.querySelector('.insights-color-dot')).toHaveStyle({ backgroundColor: '#f05228' })
    await user.click(first)
    expect(first).toHaveAttribute('aria-pressed', 'false')
    expect(second).toHaveAttribute('aria-pressed', 'true')
    expect(within(legend).getByRole('button', { name: 'Other' }).querySelector('img')).toBeNull()

    const share = screen.getByRole('heading', { name: 'Period Share' }).closest('.insights-share-card')!
    expect(share.querySelectorAll('img[alt="OpenAI"]')).toHaveLength(2)
    expect(share.querySelectorAll('img')).toHaveLength(2)
    const saver = screen.getByRole('heading', { name: 'Top savers' }).closest('.insights-top-savers')!
    expect(saver.querySelector('img[alt="OpenAI"]')).toBeVisible()
    expect(saver.querySelector('.insights-top-saver-fill')).toHaveStyle({ backgroundColor: '#7c3aed' })
  })

  it('puts Vendor before Model in the shared ranking header and sorts them independently', async () => {
    const fixture = makeModelsFixture('day')
    fixture.models[0].model = 'gpt-5.4'
    fixture.models[1].model = 'claude-opus'
    fixture.models[2].model = 'codex-mini'
    const user = userEvent.setup()
    const onSelectModel = vi.fn()
    render(<ModelRankingSection models={fixture} loading={false} error={null} onRetry={vi.fn()} onSelectModel={onSelectModel} />)

    const header = screen.getAllByRole('columnheader')[0]
    const vendor = within(header).getByRole('button', { name: 'Vendor' })
    const model = within(header).getByRole('button', { name: 'Model' })
    const tokens = screen.getByRole('button', { name: 'Tokens' })
    expect(within(header).getAllByRole('button')).toEqual([vendor, model])
    // 排序箭头使用内联 SVG 图标而非 Unicode 符号，避免移动端将 ↕ 渲染为彩色 emoji。
    for (const button of screen.getAllByRole('columnheader').flatMap((th) => within(th).getAllByRole('button'))) {
      expect(button.textContent).not.toMatch(/[↕▲▼]/)
      const icon = button.querySelector('svg.insights-sort-indicator')
      expect(icon).not.toBeNull()
      expect(icon).toHaveAttribute('aria-hidden', 'true')
      expect(icon).toHaveAttribute('focusable', 'false')
    }
    expect(vendor.querySelector('svg.insights-sort-indicator')).toHaveAttribute('data-sort-direction', 'none')
    expect(model.querySelector('svg.insights-sort-indicator')).toHaveAttribute('data-sort-direction', 'none')
    expect(tokens.querySelector('svg.insights-sort-indicator')).toHaveAttribute('data-sort-direction', 'desc')
    const names = () => screen.getAllByRole('row').slice(1).map((row) => within(row).getByRole('button').textContent)
    const firstCell = screen.getByRole('button', { name: 'Inspect gpt-5.4 details' }).closest('td')!
    expect(within(firstCell).getByText('OpenAI')).toBeVisible()
    expect(within(firstCell).getByAltText('')).toHaveAttribute('src', expect.stringContaining('/openai.svg'))

    vendor.focus()
    await user.keyboard('{Enter}')
    expect(names()).toEqual(['claude-opus', 'gpt-5.4', 'codex-mini'])
    expect(header).toHaveAttribute('aria-sort', 'ascending')
    expect(vendor).toHaveAttribute('aria-pressed', 'true')
    expect(vendor.querySelector('svg.insights-sort-indicator')).toHaveAttribute('data-sort-direction', 'asc')
    expect(tokens.querySelector('svg.insights-sort-indicator')).toHaveAttribute('data-sort-direction', 'none')
    await user.keyboard(' ')
    expect(names()).toEqual(['gpt-5.4', 'codex-mini', 'claude-opus'])
    expect(header).toHaveAttribute('aria-sort', 'descending')
    expect(vendor.querySelector('svg.insights-sort-indicator')).toHaveAttribute('data-sort-direction', 'desc')
    await user.click(model)
    expect(names()).toEqual(['claude-opus', 'codex-mini', 'gpt-5.4'])
    expect(model).toHaveAttribute('aria-pressed', 'true')
    expect(vendor).toHaveAttribute('aria-pressed', 'false')
    expect(model.querySelector('svg.insights-sort-indicator')).toHaveAttribute('data-sort-direction', 'asc')
    expect(vendor.querySelector('svg.insights-sort-indicator')).toHaveAttribute('data-sort-direction', 'none')
    await user.click(within(firstCell).getByText('OpenAI'))
    expect(onSelectModel).toHaveBeenCalledExactlyOnceWith('gpt-5.4')
  })

  it('renders KPI cards, Top Models, Period Share, and sortable Model Rankings without headcount or outer data-board', async () => {
    const requestedUrls: string[] = []
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      requestedUrls.push(url)
      if (url.includes('/v1/admin/session')) {
        return Promise.resolve(jsonResponse({ enabled: true, authenticated: false }))
      }
      if (url.includes('/v1/insights/overview')) {
        return Promise.resolve(jsonResponse(makeOverviewFixture()))
      }
      if (url.includes('/v1/insights/models/')) {
        const detail: ModelDetailResponse = {
          generated_at: '2026-12-02T12:30:00Z',
          today: '2026-12-02',
          data_since: '2026-11-30',
          cost_basis: 'current_catalog',
          model: 'model-alpha',
          granularity: 'day',
          starts: ['2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02'],
          partial: [false, false, false, true],
          final: [true, true, false, false],
          buckets: makeColumnar(4, {
            total_tokens: [null, '240000', '360000', '60000'],
            input_tokens: [null, '160000', '240000', '40000'],
            output_tokens: [null, '80000', '120000', '20000'],
            cache_read_tokens: [null, '80000', '120000', '10000'],
            request_count: [null, '20', '30', '6'],
            success_count: [null, '20', '29', '6'],
            ttft_sum_ms: [null, '4000.000', '6000.000', '1200.000'],
            ttft_samples: [null, '20', '29', '6'],
            latency_sum_ms: [null, '20000.000', '30000.000', '6000.000'],
            latency_samples: [null, '20', '29', '6'],
            cost: [null, '24.00', '36.00', '6.00'],
          }),
          current: makeSummary({
            total_tokens: '660000', input_tokens: '440000', output_tokens: '220000', cache_read_tokens: '210000',
            request_count: '56', success_count: '55', ttft_sum_ms: '11200.000', ttft_samples: '55',
            latency_sum_ms: '56000.000', latency_samples: '55',
          }),
          current_complete: makeSummary({
            total_tokens: '600000',
            input_tokens: '400000',
            output_tokens: '200000',
            cache_read_tokens: '200000',
            request_count: '50',
            success_count: '49',
            ttft_sum_ms: '10000.000',
            ttft_samples: '50',
            latency_sum_ms: '50000.000',
            latency_samples: '50',
          }),
          previous: makeSummary({ total_tokens: '400000', request_count: '40' }),
          first_seen: '2026-11-30',
          cost: '66.00',
          cache_savings: '1.50',
        }
        return Promise.resolve(jsonResponse(detail))
      }
      if (url.includes('/v1/insights/models')) {
        const parsed = new URL(url, 'http://localhost')
        const gran = (parsed.searchParams.get('granularity') ?? 'day') as 'day' | 'week'
        const rankBy = (parsed.searchParams.get('rank_by') ?? 'tokens') as 'tokens' | 'requests' | 'cost'
        return Promise.resolve(jsonResponse(makeModelsFixture(gran, rankBy)))
      }
      return Promise.resolve(jsonResponse({}, 404))
    }))

    const onSelectModel = vi.fn()
    const user = userEvent.setup()
    const { container } = renderInsights({ onSelectModel })

    // 加载态同样在 .insights-kpi-grid 内按新顺序与大/小卡片分类渲染 5 张占位 KPI 卡，保持相同网格排布。
    const loadingKpiCards = Array.from(
      container.querySelectorAll<HTMLElement>('.insights-kpi-grid > .insights-kpi-card'),
    )
    expect(loadingKpiCards.map((card) => card.dataset.kpi)).toEqual([
      'tokens',
      'cost',
      'models',
      'requests',
      'successRate',
    ])
    expect(loadingKpiCards.map((card) => (
      card.classList.contains('insights-kpi-card--large') ? 'large' : 'compact'
    ))).toEqual(['large', 'large', 'compact', 'compact', 'compact'])

    // 等待数据加载并验证顶部更新时间戳与无最外层 data-board。
    expect(screen.queryByText(/^Updated /)).not.toBeInTheDocument()
    const update = (await screen.findByText('Updated Dec 2 at 12:30 UTC')).closest('time')!
    expect(update).toHaveAttribute('datetime', '2026-12-02T12:30:00Z')
    expect(update).toHaveAttribute('title', '2026-12-02 12:30:00 UTC')
    expect(within(update).getByText('Updated 2026-12-02 at 12:30:00 UTC')).toHaveClass('sr-only')
    const shell = container.querySelector('.insights-shell')
    expect(shell).not.toHaveAttribute('data-board')

    // ① KPI 5 张卡：按 Tokens → 估算花费 → 活跃模型 → 请求数 → 成功率 顺序渲染，含昨日值、涨跌、今日进行中、14 天小折线与 BigInt 精确数值。
    const kpiSection = screen.getByRole('region', { name: 'Daily overview KPIs' })
    expect(within(kpiSection).getByText('Dec 1, 2026 (UTC)')).toHaveAttribute('datetime', '2026-12-01')
    expect(within(kpiSection).getByText('Change from Nov 30')).toBeVisible()
    const kpiCards = Array.from(kpiSection.querySelectorAll<HTMLElement>('.insights-kpi-card'))
    expect(kpiCards.map((card) => card.dataset.kpi)).toEqual([
      'tokens',
      'cost',
      'models',
      'requests',
      'successRate',
    ])
    expect(kpiCards.map((card) => card.querySelector('.insights-kpi-label')?.textContent)).toEqual([
      'Tokens',
      'Estimated Cost',
      'Active Models',
      'Requests',
      'Success Rate',
    ])
    const tokensCard = kpiSection.querySelector('[data-kpi="tokens"]') as HTMLElement
    expect(tokensCard).toHaveClass('insights-kpi-card--large')
    expect(within(tokensCard).getByText('18014.40 T')).toBeVisible()
    expect(within(tokensCard).getByTitle('18,014,398,509,481,986')).toBeVisible()
    const tokensDelta = tokensCard.querySelector('.insights-delta') as HTMLElement
    expect(tokensDelta).toHaveTextContent('+100.0%')
    expect(tokensDelta.textContent).not.toMatch(/[▲▼]/)
    expect(tokensDelta.querySelector('svg.insights-delta-icon')).toHaveAttribute('data-trend-direction', 'up')
    expect(tokensCard.querySelector('.insights-kpi-today')).toHaveTextContent('Today (in progress): 350.00 K')
    expect(within(tokensCard).getByText('350.00 K')).toBeVisible()
    expect(tokensCard.querySelector('.insights-kpi-today .sr-only')).toBeNull()

    const costCard = kpiSection.querySelector('[data-kpi="cost"]') as HTMLElement
    expect(costCard).toHaveClass('insights-kpi-card--large')
    expect(within(costCard).getByText('$30.00')).toBeVisible()
    expect(costCard.querySelector('.insights-kpi-today')).toHaveTextContent('Today (in progress): $4.25')
    expect(within(costCard).getByText('$4.25')).toBeVisible()
    expect(costCard.querySelector('.insights-kpi-today .sr-only')).toBeNull()

    // 小卡片（活跃模型、请求数、成功率）视觉展示短文案「Today …」，读屏文本提供完整「Today (in progress): …」。
    const modelsCard = kpiSection.querySelector('[data-kpi="models"]') as HTMLElement
    expect(modelsCard).toHaveClass('insights-kpi-card--compact')
    expect(modelsCard.querySelector('.insights-kpi-today-text')?.textContent).toBe('Today 4')
    expect(modelsCard.querySelector('.insights-kpi-today-text')).toHaveAttribute('aria-hidden', 'true')
    expect(modelsCard.querySelector('.insights-kpi-today .sr-only')?.textContent).toBe('Today (in progress): 4')

    const requestsCard = kpiSection.querySelector('[data-kpi="requests"]') as HTMLElement
    expect(requestsCard).toHaveClass('insights-kpi-card--compact')
    expect(requestsCard.querySelector('.insights-kpi-today-text')?.textContent).toBe('Today 25')
    expect(requestsCard.querySelector('.insights-kpi-today .sr-only')?.textContent).toBe('Today (in progress): 25')

    const successRateCard = kpiSection.querySelector('[data-kpi="successRate"]') as HTMLElement
    expect(successRateCard).toHaveClass('insights-kpi-card--compact')
    expect(successRateCard.querySelector('.insights-kpi-today-text')?.textContent).toBe('Today 100.00%')
    expect(successRateCard.querySelector('.insights-kpi-today .sr-only')?.textContent).toBe('Today (in progress): 100.00%')
    expect(kpiCards.map(card => card.querySelector('.insights-kpi-today-value')?.getAttribute('title')))
      .toEqual(['350,000', '$4.25 USD', '4', '25', '100.00 %'])
    expect(within(kpiSection).getAllByTestId('insights-sparkline-canvas')).toHaveLength(5)

    // ② Top Models 不再显示「半透明柱」说明小标签与面板副标题。
    const topModelsCard = screen.getByRole('heading', { name: 'Top Models' }).closest('.insights-top-models-card') as HTMLElement
    expect(within(topModelsCard).queryByText(/Translucent bar/)).not.toBeInTheDocument()
    expect(topModelsCard.querySelector('.insights-panel-sub')).toBeNull()
    expect(screen.getByTestId('insights-bar-canvas')).toBeVisible()

    // ⑥ Token 结构：4 张比例趋势小折线图与本期数值、读屏摘要，旧 100% 堆叠图已移除。
    const profileSection = screen.getByRole('heading', { name: 'Token Profile' }).closest('.insights-composition-grid') as HTMLElement
    expect(profileSection.querySelector('.insights-panel-sub')).toBeNull()
    expect(within(profileSection).queryByTestId('insights-combo-canvas')).not.toBeInTheDocument()
    expect(within(profileSection).queryByRole('heading', { name: 'Token Composition' })).not.toBeInTheDocument()

    const profileCard = profileSection.querySelector('.insights-profile-card') as HTMLElement
    expect(within(profileCard).getAllByTestId('insights-sparkline-canvas')).toHaveLength(4)

    const hitTile = profileCard.querySelector('[data-profile-metric="cacheHitRate"]') as HTMLElement
    expect(within(hitTile).getByText('Cache Hit Rate')).toBeVisible()
    expect(within(hitTile).getByText('40.0%')).toBeVisible()
    expect(within(hitTile).getByText('Cache Hit Rate: 40.0%')).toBeInTheDocument()

    const avgTile = profileCard.querySelector('[data-profile-metric="avgTokensPerRequest"]') as HTMLElement
    expect(within(avgTile).getByText('Avg Tokens / Request')).toBeVisible()
    expect(within(avgTile).getByText('10.00 K')).toBeVisible()
    expect(within(avgTile).getByText('Avg Tokens / Request: 10.00 K')).toBeInTheDocument()

    const outInTile = profileCard.querySelector('[data-profile-metric="outputInputRatio"]') as HTMLElement
    expect(within(outInTile).getByText('Output / Input')).toBeVisible()
    expect(within(outInTile).getByText('42.9%')).toBeVisible()
    expect(within(outInTile).getByText('Output / Input: 42.9%')).toBeInTheDocument()

    const reasoningTile = profileCard.querySelector('[data-profile-metric="reasoningOutputRatio"]') as HTMLElement
    expect(within(reasoningTile).getByText('Reasoning / Output')).toBeVisible()
    expect(within(reasoningTile).getByText('33.3%')).toBeVisible()
    expect(within(reasoningTile).getByText('Reasoning / Output: 33.3%')).toBeInTheDocument()

    const savingsCard = profileSection.querySelector('.insights-savings-card') as HTMLElement
    expect(within(savingsCard).getByText('Top savers')).toBeVisible()
    // 本期含缺价模型：读取占比 280 K / 1 M，不是输入命中率 40% 或 alpha 的节省贡献率 100%。
    expect(within(savingsCard).getByText('Cache Read Tokens')).toBeVisible()
    expect(within(savingsCard).getByText('280.00 K')).toHaveAttribute('title', '280,000')
    expect(within(savingsCard).getByText('Total Tokens')).toBeVisible()
    expect(within(savingsCard).getByText('1.00 M')).toHaveAttribute('title', '1,000,000')
    expect(within(savingsCard).getByText('Read / Total')).toBeVisible()
    expect(within(savingsCard).getByText('28.0%')).toBeVisible()
    expect(within(savingsCard).queryByText(/Before savings|Est\. cost|Savings rate/)).not.toBeInTheDocument()
    // 条目较少时保持紧凑，不拉开行间距。
    expect(savingsCard.querySelector('.insights-top-savers-list')).not.toHaveClass('insights-top-savers-list--spread')
    // 「花费按当前目录估算」只在排行表右上角保留一处。
    expect(within(savingsCard).queryByText('Costs estimated from current catalog')).not.toBeInTheDocument()
    expect(within(savingsCard).queryByText('Period cache hit rate')).not.toBeInTheDocument()
    expect(within(savingsCard).queryByText(/models priced/)).not.toBeInTheDocument()
    // 仅有 1 个模型有正向节省，展示 1 行且无点击按钮。
    const saverItems = within(savingsCard).getAllByRole('listitem')
    expect(saverItems).toHaveLength(1)
    expect(saverItems[0]).toHaveTextContent('model-alpha')
    expect(saverItems[0]).toHaveTextContent('$1.50')
    expect(saverItems[0]).toHaveTextContent('100.0%')
    expect(within(saverItems[0]).queryByRole('button')).not.toBeInTheDocument()
    expect(within(saverItems[0]).getByTitle('model-alpha')).toBeVisible()

    expect(savingsCard.querySelector('.insights-savings-note')).toBeNull()
    const missingHintBtn = within(savingsCard).getByRole('button', {
      name: 'Savings exclude 2 models missing cache pricing',
    })
    expect(missingHintBtn).toHaveAttribute('aria-expanded', 'false')
    expect(within(savingsCard).getByRole('tooltip')).toHaveTextContent(
      'Savings exclude 2 models missing cache pricing',
    )

    // ④ 本期份额：中心显示本期总量（1.00 M，含今日的 100 K）。
    const shareCard = screen.getByRole('heading', { name: 'Period Share' }).closest('.insights-share-card') as HTMLElement
    expect(within(shareCard).getByText('Total tokens')).toBeVisible()
    expect(within(shareCard).getByText('1.00 M')).toBeVisible()
    expect(within(shareCard).getByText('60.0%')).toBeVisible()
    expect(within(shareCard).getByText('30.0%')).toBeVisible()
    expect(within(shareCard).getByText('10.0%')).toBeVisible()

    // ⑤ 排行表：单个 tbody，10 列，model-beta previous 为 null 显示「—」，预留行点击回调生效。
    const rankingTable = screen.getByRole('table')
    expect(rankingTable.querySelectorAll('tbody')).toHaveLength(1)
    expect(within(rankingTable).getAllByRole('columnheader')).toHaveLength(10)

    const bodyRows = within(rankingTable).getAllByRole('row').slice(1)
    expect(bodyRows).toHaveLength(3)
    expect(bodyRows[0]).toHaveTextContent('model-alpha')
    expect(bodyRows[0]).toHaveTextContent('+50.0%')
    expect(rankingCell(bodyRows[0], 'TTFT')).toHaveTextContent('200 ms')
    expect(rankingCell(bodyRows[0], 'Latency')).toHaveTextContent('1.00 s')
    expect(bodyRows[1]).toHaveTextContent('model-beta')
    expect(bodyRows[1]).toHaveTextContent('—')
    expect(rankingCell(bodyRows[1], 'TTFT')).toHaveTextContent('100 ms')
    expect(rankingCell(bodyRows[1], 'Latency')).toHaveTextContent('600 ms')
    expect(bodyRows[2]).toHaveTextContent('model-gamma')
    expect(bodyRows[2]).toHaveTextContent('-50.0%')
    expect(rankingCell(bodyRows[2], 'TTFT')).toHaveTextContent('150 ms')
    expect(rankingCell(bodyRows[2], 'Latency')).toHaveTextContent('800 ms')

    // 键盘和点击排序（点击 TTFT 列头按升序排列：model-beta 100ms < model-gamma 150ms < model-alpha 200ms）。
    const ttftHeaderBtn = within(rankingTable).getByRole('button', { name: /TTFT/ })
    ttftHeaderBtn.focus()
    await user.keyboard('{Enter}')
    const sortedAscRows = within(rankingTable).getAllByRole('row').slice(1)
    expect(sortedAscRows[0]).toHaveTextContent('model-beta')
    expect(sortedAscRows[1]).toHaveTextContent('model-gamma')
    expect(sortedAscRows[2]).toHaveTextContent('model-alpha')
    expect(ttftHeaderBtn.closest('th')).toHaveAttribute('aria-sort', 'ascending')

    // 再按一次切降序。
    await user.click(ttftHeaderBtn)
    const sortedDescRows = within(rankingTable).getAllByRole('row').slice(1)
    expect(sortedDescRows[0]).toHaveTextContent('model-alpha')
    expect(ttftHeaderBtn.closest('th')).toHaveAttribute('aria-sort', 'descending')

    // 点击排行表行按钮打开模型详情弹窗，并触发外部 onSelectModel 回调。
    await user.click(within(rankingTable).getByRole('button', { name: 'Inspect model-alpha details' }))
    expect(onSelectModel).toHaveBeenCalledWith('model-alpha')
    expect(await screen.findByRole('dialog')).toBeVisible()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

    // 公开范围：页面不出现任何人数或座位数据字段。
    expect(container.textContent).not.toMatch(/seat_count|user_count|seats|registered users/i)
    expect(requestedUrls.some((u) => u.includes('/v1/insights/overview'))).toBe(true)
  })

  it('refetches on rank_by and granularity switch, skips network on value/percent and linear/log toggles, and reuses 60s cache', async () => {
    const modelRequests: string[] = []
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/v1/admin/session')) {
        return Promise.resolve(jsonResponse({ enabled: false, authenticated: false }))
      }
      if (url.includes('/v1/insights/overview')) {
        return Promise.resolve(jsonResponse(makeOverviewFixture()))
      }
      if (url.includes('/v1/insights/models')) {
        modelRequests.push(url)
        const parsed = new URL(url, 'http://localhost')
        const gran = (parsed.searchParams.get('granularity') ?? 'day') as 'day' | 'week'
        const rankBy = (parsed.searchParams.get('rank_by') ?? 'tokens') as 'tokens' | 'requests' | 'cost'
        return Promise.resolve(jsonResponse(makeModelsFixture(gran, rankBy)))
      }
      return Promise.resolve(jsonResponse({}, 404))
    }))

    const user = userEvent.setup()
    renderInsights()
    await screen.findByTestId('insights-bar-canvas')
    expect(modelRequests).toEqual(['/v1/insights/models?granularity=day&top=10&rank_by=tokens'])

    // 切换「数值 / 百分比」与「线性 / 对数」只重画，不请求接口，且 updateMode 为 'none'。
    await user.click(screen.getByRole('button', { name: '%' }))
    expect(modelRequests).toHaveLength(1)
    expect(chartMocks.barCalls.at(-1)?.updateMode).toBe('none')

    // HTML 图例支持键盘切换且不触发额外请求。
    const legendGroup = screen.getByRole('group', { name: 'Toggle model series' })
    const alphaLegendBtn = within(legendGroup).getByRole('button', { name: 'model-alpha' })
    expect(alphaLegendBtn).toHaveAttribute('aria-pressed', 'true')
    alphaLegendBtn.focus()
    await user.keyboard('{Enter}')
    expect(alphaLegendBtn).toHaveAttribute('aria-pressed', 'false')
    expect(modelRequests).toHaveLength(1)
    await user.keyboard(' ')
    expect(alphaLegendBtn).toHaveAttribute('aria-pressed', 'true')
    expect(modelRequests).toHaveLength(1)

    await user.click(screen.getByRole('button', { name: 'Log' }))
    expect(modelRequests).toHaveLength(1)
    const logCall = chartMocks.barCalls.at(-1)!
    expect(logCall.updateMode).toBe('none')
    expect((logCall.options.scales as { y: { type: string } }).y.type).toBe('logarithmic')

    // 切换指标（Tokens -> Requests）带 rank_by=requests 重新请求。
    const metricGroup = screen.getByRole('group', { name: 'Metric' })
    await user.click(within(metricGroup).getByRole('button', { name: 'Requests' }))
    expect(await screen.findByText('Total requests')).toBeVisible()
    await waitFor(() => {
      expect(modelRequests).toEqual([
        '/v1/insights/models?granularity=day&top=10&rank_by=tokens',
        '/v1/insights/models?granularity=day&top=10&rank_by=requests',
      ])
    })

    // 切换到「52 周」（granularity=week）：重新请求，排行表环比恒为「—」。
    await user.click(screen.getByRole('button', { name: '52 Weeks' }))
    await waitFor(() => {
      expect(modelRequests).toContain('/v1/insights/models?granularity=week&top=10&rank_by=requests')
    })
    await waitFor(() => {
      const weekRows = within(screen.getByRole('table')).getAllByRole('row').slice(1)
      for (const row of weekRows) {
        expect(rankingCell(row, 'PoP')).toHaveTextContent('—')
      }
    })
    expect(screen.getByText('Dec 1, 2026 (UTC)')).toBeVisible()
    expect(screen.getByText('Change from Nov 30')).toBeVisible()
    // ⑥ 切换到周视图后 4 张比例小图均使用周桶横轴。
    const recentProfileCalls = chartMocks.lineCalls.filter((c) => c.ariaLabel?.endsWith('trend chart')).slice(-4)
    expect(recentProfileCalls).toHaveLength(4)
    for (const call of recentProfileCalls) {
      expect(call.data.labels).toEqual(['11-16', '11-23', '11-30*'])
    }
    expect(chartMocks.comboCalls).toHaveLength(0)

    // 60s 内切回「30 天」直接复用缓存，零新增请求。
    const countBeforeReturn = modelRequests.length
    await user.click(screen.getByRole('button', { name: '30 Days' }))
    expect(await within(screen.getByRole('table')).findByText('+50.0%')).toBeVisible()
    expect(modelRequests).toHaveLength(countBeforeReturn)
  })

  it('rolls back active control highlight when a switch fetch fails and retries cleanly', async () => {
    let failCost = true
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/v1/admin/session')) {
        return Promise.resolve(jsonResponse({ enabled: false, authenticated: false }))
      }
      if (url.includes('/v1/insights/overview')) {
        return Promise.resolve(jsonResponse(makeOverviewFixture()))
      }
      if (url.includes('/v1/insights/models')) {
        const parsed = new URL(url, 'http://localhost')
        const rankBy = (parsed.searchParams.get('rank_by') ?? 'tokens') as 'tokens' | 'requests' | 'cost'
        if (rankBy === 'cost' && failCost) {
          return Promise.resolve(jsonResponse({ error: { code: 'insights_busy', message: 'busy' } }, 503))
        }
        const generated_at = rankBy === 'cost' ? '2026-12-02T12:34:31Z' : '2026-12-02T12:32:01Z'
        return Promise.resolve(jsonResponse({ ...makeModelsFixture('day', rankBy), generated_at }))
      }
      return Promise.resolve(jsonResponse({}, 404))
    }))

    const user = userEvent.setup()
    renderInsights()
    await screen.findByTestId('insights-bar-canvas')
    expect(screen.getByText('Updated Dec 2 at 12:32 UTC')).toBeVisible()

    const metricGroup = screen.getByRole('group', { name: 'Metric' })
    const tokensBtn = within(metricGroup).getByRole('button', { name: 'Tokens' })
    const costBtn = within(metricGroup).getByRole('button', { name: 'Cost' })
    expect(tokensBtn).toHaveAttribute('aria-pressed', 'true')

    await user.click(costBtn)
    expect(await screen.findByRole('alert')).toHaveTextContent('Insights server is busy computing')
    // 失败后按钮高亮回退到当前仍展示的 Tokens。
    expect(tokensBtn).toHaveAttribute('aria-pressed', 'true')
    expect(costBtn).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByText('Total tokens')).toBeVisible()
    expect(screen.getByTitle('2026-12-02 12:32:01 UTC')).toBeVisible()

    failCost = false
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => {
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })
    expect(costBtn).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText('Estimated cost')).toBeVisible()
    expect(screen.getByTitle('2026-12-02 12:34:31 UTC')).toBeVisible()
  })

  it('falls back to the overview timestamp and includes the year across the UTC year boundary', async () => {
    const overview = makeOverviewFixture()
    overview.starts = ['2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01']
    overview.today = '2027-01-01'
    overview.generated_at = '2027-01-01T00:03:07.123Z'
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/v1/admin/session')) return Promise.resolve(jsonResponse({ enabled: false, authenticated: false }))
      if (url.includes('/overview')) return Promise.resolve(jsonResponse(overview))
      return Promise.resolve(jsonResponse({ error: { code: 'insights_busy' } }, 503))
    }))
    renderInsights()
    const update = (await screen.findByText('Updated Jan 1, 2027 at 00:03 UTC')).closest('time')!
    expect(update).toHaveAttribute('datetime', overview.generated_at)
    expect(update).toHaveAttribute('title', '2027-01-01 00:03:07 UTC')
    act(() => setLocale('zh'))
    expect(screen.getByText('更新于 2027 年 1 月 1 日 00:03 UTC')).toBeVisible()
  })

  it('includes the comparison year across January 1 and omits comparisons with no usable baseline', () => {
    const overview = makeOverviewFixture()
    overview.starts = ['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02']
    overview.today = '2027-01-02'
    const state = { loading: false, error: null, onRetry: vi.fn() }
    const { rerender } = render(<KpiSection overview={overview} generatedAt={null} {...state} />)
    expect(screen.getByText('Jan 1, 2027 (UTC)')).toBeVisible()
    expect(screen.getByText('Change from Dec 31, 2026')).toBeVisible()
    act(() => setLocale('zh'))
    expect(screen.getByText('与 2026 年 12 月 31 日相比')).toBeVisible()

    const days = { ...makeColumnar(4, { total_tokens: [null, '0', '100', '5'] }), model_count: [null, '0', '1', '1'] }
    rerender(<KpiSection overview={{ ...overview, days }} generatedAt={null} {...state} />)
    expect(screen.getByText('2027 年 1 月 1 日（UTC）')).toBeVisible()
    expect(screen.queryByText(/相比/)).not.toBeInTheDocument()
  })

  it('shows today-only models in the chart, period share and rankings without a complete-day KPI comparison', async () => {
    const onlyTodayOverview: OverviewResponse = {
      generated_at: '2026-12-02T12:00:00Z',
      today: '2026-12-02',
      data_since: '2026-12-02',
      cost_basis: 'current_catalog',
      starts: ['2026-12-01', '2026-12-02'],
      partial: [false, true],
      final: [true, false],
      days: {
        ...makeColumnar(2, {
          total_tokens: [null, '50000'],
          request_count: [null, '5'],
          success_count: [null, '5'],
          cost: [null, '0.50'],
        }),
        model_count: [null, '1'],
      },
    }
    const onlyTodayModels: ModelsResponse = {
      generated_at: '2026-12-02T12:00:00Z',
      today: '2026-12-02',
      data_since: '2026-12-02',
      cost_basis: 'current_catalog',
      granularity: 'day',
      top: '10',
      rank_by: 'tokens',
      starts: ['2026-12-01', '2026-12-02'],
      partial: [false, true],
      final: [true, false],
      total: makeColumnar(2, { total_tokens: [null, '50000'] }),
      series: [{ model: 'model-today', ...makeColumnar(2, { total_tokens: [null, '50000'] }) }],
      other: makeColumnar(2, { total_tokens: [null, '0'] }),
      models: [{
        model: 'model-today',
        current: makeSummary({ total_tokens: '50000', request_count: '5', success_count: '5' }),
        current_complete: null,
        previous: null,
        first_seen: '2026-12-02',
        cost: '0.50',
        cache_savings: null,
      }],
    }

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/v1/admin/session')) {
        return Promise.resolve(jsonResponse({ enabled: false, authenticated: false }))
      }
      if (url.includes('/v1/insights/overview')) {
        return Promise.resolve(jsonResponse(onlyTodayOverview))
      }
      return Promise.resolve(jsonResponse(onlyTodayModels))
    }))

    renderInsights()

    // 顶部 KPI 仍区分完整日与今日进行中，模型图表、份额与排行均含今天。
    const todayTokens = await within(screen.getByRole('region', { name: 'Daily overview KPIs' })).findByText('50.00 K')
    expect(todayTokens).toBeVisible()
    expect(todayTokens.closest('.insights-kpi-today')).toHaveTextContent('Today (in progress): 50.00 K')
    expect(screen.getByText('Complete UTC days')).toBeVisible()
    expect(screen.queryByText(/Change from/)).not.toBeInTheDocument()
    expect(screen.getByTestId('insights-bar-canvas')).toBeVisible()
    expect(screen.getByText(/Stacked bar chart of Tokens .*Top model: model-today\./)).toBeInTheDocument()
    expect(screen.queryByText(/with no recorded usage/i)).not.toBeInTheDocument()
    expect(screen.getByText('Doughnut chart of Tokens share for this period. Total 50.00 K; leading model model-today.')).toBeInTheDocument()
    expect(within(screen.getByRole('table')).getByText('model-today')).toBeVisible()

    setLocale('zh')
    expect(await screen.findByText(/按Tokens统计的堆叠柱状图.*排名第一为 model-today。/)).toBeInTheDocument()
    expect(screen.queryByText(/暂无用量记录/)).not.toBeInTheDocument()
  })

  it('keeps rendered data aligned with the previous granularity while waiting for a new granularity response', async () => {
    let resolveWeek!: (response: Response) => void
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/v1/admin/session')) {
        return Promise.resolve(jsonResponse({ enabled: false, authenticated: false }))
      }
      if (url.includes('/v1/insights/overview')) {
        return Promise.resolve(jsonResponse(makeOverviewFixture()))
      }
      if (url.includes('granularity=week')) {
        return new Promise<Response>((resolve) => {
          resolveWeek = resolve
        })
      }
      return Promise.resolve(jsonResponse(makeModelsFixture('day', 'tokens')))
    }))

    const user = userEvent.setup()
    renderInsights()
    expect(await within(await screen.findByRole('table')).findByText('+50.0%')).toBeVisible()

    const weekButton = screen.getByRole('button', { name: '52 Weeks' })
    await user.click(weekButton)

    // 按钮立即高亮，但在周粒度响应返回前，表格仍展示已渲染的日粒度数据（含环比）。
    expect(weekButton).toHaveAttribute('aria-pressed', 'true')
    expect(within(screen.getByRole('table')).getByText('+50.0%')).toBeVisible()
    const headers = ['Period Share', 'Cache Read Savings (est.)'].map(name =>
      screen.getByRole('heading', { name }).closest<HTMLElement>('.insights-panel-head')!)
    for (const header of headers) {
      expect(within(header).getByText('30 Days')).toHaveAttribute('title', '2026-11-29 – 2026-12-02 UTC')
    }

    await act(async () => {
      resolveWeek(jsonResponse(makeModelsFixture('week', 'tokens')))
    })
    await waitFor(() => {
      expect(within(screen.getByRole('table')).queryByText('+50.0%')).not.toBeInTheDocument()
    })
    for (const header of headers) {
      expect(within(header).getByText('52 Weeks')).toHaveAttribute('title', '2026-11-16 – 2026-12-02 UTC')
    }
  })

  it('prefetches sibling granularity on hover and renders localized Chinese copy', async () => {
    setLocale('zh')
    const modelRequests: string[] = []
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/v1/admin/session')) {
        return Promise.resolve(jsonResponse({ enabled: false, authenticated: false }))
      }
      if (url.includes('/v1/insights/overview')) {
        return Promise.resolve(jsonResponse(makeOverviewFixture()))
      }
      if (url.includes('/v1/insights/models')) {
        modelRequests.push(url)
        const parsed = new URL(url, 'http://localhost')
        const gran = (parsed.searchParams.get('granularity') ?? 'day') as 'day' | 'week'
        return Promise.resolve(jsonResponse(makeModelsFixture(gran, 'tokens')))
      }
      return Promise.resolve(jsonResponse({}, 404))
    }))

    renderInsights()
    await screen.findByRole('table')
    const zhKpiSection = screen.getByRole('region', { name: '全站每日概览指标' })
    expect(within(zhKpiSection).getByText('更新于 12 月 2 日 12:30 UTC')).toBeVisible()
    expect(within(zhKpiSection).getByText('2026 年 12 月 1 日（UTC）')).toBeVisible()
    expect(within(zhKpiSection).getByText('与 11 月 30 日相比')).toBeVisible()
    expect(
      Array.from(zhKpiSection.querySelectorAll<HTMLElement>('.insights-kpi-card .insights-kpi-label'))
        .map((node) => node.textContent),
    ).toEqual(['Tokens', '估算花费', '活跃模型', '请求数', '成功率'])
    // 中文大卡片保留「今日进行中：…」，小卡片展示短文案「今日 …」并用读屏文本保留完整含义。
    const zhTokensCard = zhKpiSection.querySelector('[data-kpi="tokens"]') as HTMLElement
    expect(zhTokensCard.querySelector('.insights-kpi-today')).toHaveTextContent('今日进行中：350.00 K')
    expect(within(zhTokensCard).getByText('350.00 K')).toBeVisible()
    const zhCostCard = zhKpiSection.querySelector('[data-kpi="cost"]') as HTMLElement
    expect(zhCostCard.querySelector('.insights-kpi-today')).toHaveTextContent('今日进行中：$4.25')
    expect(within(zhCostCard).getByText('$4.25')).toBeVisible()
    const zhModelsCard = zhKpiSection.querySelector('[data-kpi="models"]') as HTMLElement
    expect(zhModelsCard.querySelector('.insights-kpi-today-text')?.textContent).toBe('今日 4')
    expect(zhModelsCard.querySelector('.insights-kpi-today-text')).toHaveAttribute('aria-hidden', 'true')
    expect(zhModelsCard.querySelector('.insights-kpi-today .sr-only')?.textContent).toBe('今日进行中：4')
    const zhRequestsCard = zhKpiSection.querySelector('[data-kpi="requests"]') as HTMLElement
    expect(zhRequestsCard.querySelector('.insights-kpi-today-text')?.textContent).toBe('今日 25')
    expect(zhRequestsCard.querySelector('.insights-kpi-today .sr-only')?.textContent).toBe('今日进行中：25')
    const zhSuccessCard = zhKpiSection.querySelector('[data-kpi="successRate"]') as HTMLElement
    expect(zhSuccessCard.querySelector('.insights-kpi-today-text')?.textContent).toBe('今日 100.00%')
    expect(zhSuccessCard.querySelector('.insights-kpi-today .sr-only')?.textContent).toBe('今日进行中：100.00%')
    const zhShare = screen.getByRole('heading', { name: '本期份额' })
    expect(zhShare).toBeVisible()
    const shareCard = within(zhShare.closest<HTMLElement>('.insights-share-card')!)
    expect(shareCard.getByText('30 天')).toBeVisible()
    expect(shareCard.getByText('Tokens 总量')).toBeVisible()
    expect(screen.getByRole('heading', { name: '模型排行' })).toBeVisible()
    expect(screen.getByRole('heading', { name: 'Token 结构' })).toBeVisible()
    expect(screen.getByText('缓存命中率：40.0%')).toBeInTheDocument()
    expect(screen.getByText('平均每次请求 Tokens：10.00 K')).toBeInTheDocument()
    expect(screen.getByText('输出 / 输入：42.9%')).toBeInTheDocument()
    expect(screen.getByText('推理占输出：33.3%')).toBeInTheDocument()
    const zhSavings = screen.getByRole('heading', { name: /缓存读取节省\s*（估算）/ }).closest('.insights-savings-card') as HTMLElement
    expect(within(zhSavings).getByText('30 天')).toBeVisible()
    expect(within(zhSavings).getByText('缓存读取 Tokens')).toBeVisible()
    expect(within(zhSavings).getByText('总 Tokens')).toBeVisible()
    expect(within(zhSavings).getByText('读取占总量')).toBeVisible()
    expect(within(zhSavings).getByText('28.0%')).toBeVisible()
    expect(within(zhSavings).queryByText(/折扣前|估算花费|节省率/)).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '省得最多的模型' })).toBeVisible()
    expect(screen.queryByText('本期缓存命中率')).not.toBeInTheDocument()
    expect(screen.queryByText(/已计价/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '节省金额不含 2 个缺少缓存价格的模型' })).toBeVisible()
    expect(screen.getByRole('tooltip')).toHaveTextContent('节省金额不含 2 个缺少缓存价格的模型')

    const weekButton = screen.getByRole('button', { name: '52 周' })
    fireEvent.pointerEnter(weekButton)
    await waitFor(() => {
      expect(modelRequests).toContain('/v1/insights/models?granularity=week&top=10&rank_by=tokens')
    })
  })

  it('shows full cost amounts, muted units and group separators in the ranking table', async () => {
    const fixture = makeModelsFixture('day', 'tokens')
    fixture.models[0].cost = '5265432.10'
    fixture.models[1].current = makeSummary({
      ...fixture.models[1].current,
      request_count: '100',
      success_count: '90',
      latency_sum_ms: '650000.000',
      latency_samples: '10',
    })
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/v1/admin/session')) {
        return Promise.resolve(jsonResponse({ enabled: false, authenticated: false }))
      }
      if (url.includes('/v1/insights/overview')) {
        return Promise.resolve(jsonResponse(makeOverviewFixture()))
      }
      return Promise.resolve(jsonResponse(fixture))
    }))

    renderInsights()
    const rankingTable = await screen.findByRole('table')
    for (const name of ['Success', 'Cache Hit']) {
      expect(within(rankingTable).getByRole('columnheader', { name })).toHaveClass('insights-col-group-start')
    }

    const rows = within(rankingTable).getAllByRole('row').slice(1)
    // 花费完整显示，不缩写为 M。
    expect(rankingCell(rows[0], 'Cost')).toHaveTextContent('$5,265,432.10')
    // 单位拆成浅色小字，但文本内容与拆分前一致。
    expect(rankingCell(rows[0], 'Success')).toHaveTextContent('98.0%')
    expect(rankingCell(rows[0], 'Success').querySelector('.insights-unit')).toHaveTextContent('%')
    expect(rankingCell(rows[0], 'TTFT').querySelector('.insights-unit')).toHaveTextContent('ms')
    // 超过 60 秒的多段时长（如「1 m 05 s」）不拆单位，原样显示。
    expect(rankingCell(rows[1], 'Latency')).toHaveTextContent('1 m 05 s')
    expect(rankingCell(rows[1], 'Latency').querySelector('.insights-unit')).toBeNull()
    // 成功率不做颜色提示，与其他次要列一致。
    expect(rankingCell(rows[1], 'Success')).toHaveTextContent('90.0%')
    expect(rankingCell(rows[1], 'Success')).toHaveClass('insights-col-secondary')
  })

  it('formats TTFT and Latency columns consistently with integer ms and fixed two-decimal seconds', async () => {
    const fixture = makeModelsFixture('day', 'tokens')
    fixture.models[0].current = makeSummary({
      ...fixture.models[0].current,
      ttft_sum_ms: '1794.000',
      ttft_samples: '10',
      latency_sum_ms: '29000.000',
      latency_samples: '10',
    })
    fixture.models[1].current = makeSummary({
      ...fixture.models[1].current,
      ttft_sum_ms: '12000.000',
      ttft_samples: '10',
      latency_sum_ms: '13900.000',
      latency_samples: '10',
    })

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/v1/admin/session')) {
        return Promise.resolve(jsonResponse({ enabled: false, authenticated: false }))
      }
      if (url.includes('/v1/insights/overview')) {
        return Promise.resolve(jsonResponse(makeOverviewFixture()))
      }
      return Promise.resolve(jsonResponse(fixture))
    }))

    renderInsights()
    const rankingTable = await screen.findByRole('table')
    const rows = within(rankingTable).getAllByRole('row').slice(1)
    expect(rankingCell(rows[0], 'TTFT')).toHaveTextContent('179 ms')
    expect(rankingCell(rows[0], 'Latency')).toHaveTextContent('2.90 s')
    expect(rankingCell(rows[1], 'TTFT')).toHaveTextContent('1.20 s')
    expect(rankingCell(rows[1], 'Latency')).toHaveTextContent('1.39 s')
  })

  it('clears pending hover prefetch timer and aborts unawaited prefetches when leaving Insights', async () => {
    const weekSignals: AbortSignal[] = []
    let blockWeek = true
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/v1/admin/session')) {
        return Promise.resolve(jsonResponse({ enabled: false, authenticated: false }))
      }
      if (url.includes('/v1/insights/overview')) {
        return Promise.resolve(jsonResponse(makeOverviewFixture()))
      }
      if (url.includes('granularity=week')) {
        const signal = init!.signal as AbortSignal
        weekSignals.push(signal)
        if (blockWeek) {
          return new Promise<Response>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          })
        }
        return Promise.resolve(jsonResponse(makeModelsFixture('week', 'tokens')))
      }
      return Promise.resolve(jsonResponse(makeModelsFixture('day', 'tokens')))
    }))

    const { rerender } = render(
      <SessionProvider>
        <InsightsApp active={true} />
      </SessionProvider>,
    )
    await screen.findByTestId('insights-bar-canvas')

    // 1. 悬停「52 Weeks」后立刻切离 Insights（active=false），45ms 悬停定时器被清除，不会发起 week 请求。
    fireEvent.pointerEnter(screen.getByRole('button', { name: '52 Weeks' }))
    rerender(
      <SessionProvider>
        <InsightsApp active={false} />
      </SessionProvider>,
    )
    await new Promise((resolve) => window.setTimeout(resolve, 100))
    expect(weekSignals).toHaveLength(0)

    // 2. 回到 Insights 并触发预取，当请求仍在途且无其他等待方时离开，预取被立即取消。
    rerender(
      <SessionProvider>
        <InsightsApp active={true} />
      </SessionProvider>,
    )
    fireEvent.pointerEnter(screen.getByRole('button', { name: '52 Weeks' }))
    await waitFor(() => expect(weekSignals).toHaveLength(1))
    expect(weekSignals[0].aborted).toBe(false)

    rerender(
      <SessionProvider>
        <InsightsApp active={false} />
      </SessionProvider>,
    )
    expect(weekSignals[0].aborted).toBe(true)

    // 3. 若预取已有其他调用方在等待，离开 Insights 时保留该在途请求不被误中止。
    rerender(
      <SessionProvider>
        <InsightsApp active={true} />
      </SessionProvider>,
    )
    fireEvent.pointerEnter(screen.getByRole('button', { name: '52 Weeks' }))
    await waitFor(() => expect(weekSignals).toHaveLength(2))
    const externalWaiter = new AbortController()
    const joined = joinInFlightInsights(modelsCacheKey('week', 'tokens', 10), externalWaiter.signal)
    expect(joined).not.toBeNull()

    rerender(
      <SessionProvider>
        <InsightsApp active={false} />
      </SessionProvider>,
    )
    expect(weekSignals[1].aborted).toBe(false)

    // 清理外部等待者，避免用例间悬挂。
    blockWeek = false
    externalWaiter.abort()
    await expect(joined).rejects.toBeDefined()
  })

  it('aborts an already-dispatched idle prefetch when leaving Insights', async () => {
    vi.useFakeTimers()
    try {
      const weekSignals: AbortSignal[] = []
      vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.includes('/v1/admin/session')) {
          return Promise.resolve(jsonResponse({ enabled: false, authenticated: false }))
        }
        if (url.includes('/v1/insights/overview')) {
          return Promise.resolve(jsonResponse(makeOverviewFixture()))
        }
        if (url.includes('granularity=week')) {
          const signal = init!.signal as AbortSignal
          weekSignals.push(signal)
          return new Promise<Response>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          })
        }
        return Promise.resolve(jsonResponse(makeModelsFixture('day', 'tokens')))
      }))

      const { rerender } = render(
        <SessionProvider>
          <InsightsApp active={true} />
        </SessionProvider>,
      )

      // 推进微任务完成初始 day 快照加载，再推进 1000ms 触发空闲预取 week。
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(screen.getByTestId('insights-bar-canvas')).toBeVisible()

      await act(async () => {
        vi.advanceTimersByTime(1_050)
      })
      expect(weekSignals).toHaveLength(1)
      expect(weekSignals[0].aborted).toBe(false)

      // 空闲预取已发出但在途时离开 Insights，预取被立即取消。
      rerender(
        <SessionProvider>
          <InsightsApp active={false} />
        </SessionProvider>,
      )
      expect(weekSignals[0].aborted).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('collapses the ranking table to top 10 by default, sorts all rows while collapsed, preserves state across toggles, and supports keyboard and localized copy', async () => {
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/v1/admin/session')) {
        return Promise.resolve(jsonResponse({ enabled: false, authenticated: false }))
      }
      if (url.includes('/v1/insights/overview')) {
        return Promise.resolve(jsonResponse(makeOverviewFixture()))
      }
      if (url.includes('/v1/insights/models')) {
        const parsed = new URL(url, 'http://localhost')
        const gran = (parsed.searchParams.get('granularity') ?? 'day') as 'day' | 'week'
        const count = gran === 'week' ? 12 : 15
        return Promise.resolve(jsonResponse(makeRankedModelsFixture(count, gran)))
      }
      return Promise.resolve(jsonResponse({}, 404))
    }))

    const user = userEvent.setup()
    renderInsights()

    const rankingTable = await screen.findByRole('table')
    const rankingCard = rankingTable.closest('.insights-ranking-card') as HTMLElement

    // 默认收起显示前 10 行，表头右上角仍显示模型总数（15）。
    expect(within(rankingCard).getByText('15 models')).toBeVisible()
    let bodyRows = within(rankingTable).getAllByRole('row').slice(1)
    expect(bodyRows).toHaveLength(10)
    expect(bodyRows[0]).toHaveTextContent('model-01')
    expect(bodyRows[9]).toHaveTextContent('model-10')
    expect(within(rankingTable).queryByText('model-11')).not.toBeInTheDocument()

    const toggleBtn = within(rankingCard).getByRole('button', { name: 'Show all 15 models' })
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'false')
    expect(toggleBtn).toHaveAttribute('aria-controls', rankingTable.id)
    expect(rankingTable.id).not.toBe('')

    // 收起状态下按 TTFT 升序排序：全部 15 行先排序再取前 10（model-15..model-06）。
    const ttftHeaderBtn = within(rankingTable).getByRole('button', { name: /TTFT/ })
    await user.click(ttftHeaderBtn)
    bodyRows = within(rankingTable).getAllByRole('row').slice(1)
    expect(bodyRows).toHaveLength(10)
    expect(bodyRows[0]).toHaveTextContent('model-15')
    expect(bodyRows[9]).toHaveTextContent('model-06')
    expect(within(rankingTable).queryByText('model-01')).not.toBeInTheDocument()
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'false')

    // 键盘展开后显示全部 15 行，aria-expanded 变为 true，按钮文案切为 Show top 10。
    toggleBtn.focus()
    await user.keyboard('{Enter}')
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'true')
    expect(toggleBtn).toHaveTextContent('Show top 10')
    bodyRows = within(rankingTable).getAllByRole('row').slice(1)
    expect(bodyRows).toHaveLength(15)
    expect(bodyRows[14]).toHaveTextContent('model-01')

    // 展开状态在切换排序及切换「30 Days / 52 Weeks」时保持，不重置。
    await user.click(within(rankingTable).getByRole('button', { name: /Tokens/ }))
    expect(within(rankingTable).getAllByRole('row').slice(1)).toHaveLength(15)
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'true')

    await user.click(screen.getByRole('button', { name: '52 Weeks' }))
    expect(await within(rankingCard).findByText('12 models')).toBeVisible()
    expect(within(rankingTable).getAllByRole('row').slice(1)).toHaveLength(12)
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'true')

    // 中文文案同步验证（展开态 -> 收起态）。
    setLocale('zh')
    expect(await within(rankingCard).findByText('共 12 个模型')).toBeVisible()
    expect(toggleBtn).toHaveTextContent('收起')

    // 收起后回到 10 行，按钮显示「展开全部 12 个模型」，aria-expanded 恢复 false。
    await user.click(toggleBtn)
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'false')
    expect(toggleBtn).toHaveTextContent('展开全部 12 个模型')
    expect(within(rankingTable).getAllByRole('row').slice(1)).toHaveLength(10)
  })

  it('omits the expand toggle when there are 10 or fewer ranking models', async () => {
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/v1/admin/session')) {
        return Promise.resolve(jsonResponse({ enabled: false, authenticated: false }))
      }
      if (url.includes('/v1/insights/overview')) {
        return Promise.resolve(jsonResponse(makeOverviewFixture()))
      }
      return Promise.resolve(jsonResponse(makeRankedModelsFixture(10, 'day')))
    }))

    renderInsights()
    const rankingTable = await screen.findByRole('table')
    const rankingCard = rankingTable.closest('.insights-ranking-card') as HTMLElement

    expect(within(rankingCard).getByText('10 models')).toBeVisible()
    expect(within(rankingTable).getAllByRole('row').slice(1)).toHaveLength(10)
    expect(within(rankingCard).queryByRole('button', { name: /Show all|Show top 10/i })).not.toBeInTheDocument()
  })

  it('scrolls the table header back into view on collapse only when scrolled past top, honoring reduced motion', async () => {
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/v1/admin/session')) {
        return Promise.resolve(jsonResponse({ enabled: false, authenticated: false }))
      }
      if (url.includes('/v1/insights/overview')) {
        return Promise.resolve(jsonResponse(makeOverviewFixture()))
      }
      return Promise.resolve(jsonResponse(makeRankedModelsFixture(15, 'day')))
    }))

    let reducedMotion = false
    vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)' ? reducedMotion : false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })))

    const user = userEvent.setup()
    renderInsights()
    const rankingTable = await screen.findByRole('table')
    const tableWrap = rankingTable.closest('.insights-table-scroll') as HTMLDivElement
    const scrollIntoView = vi.fn()
    tableWrap.scrollIntoView = scrollIntoView

    let simulatedTop = 120
    vi.spyOn(tableWrap, 'getBoundingClientRect').mockImplementation(() => ({
      top: simulatedTop,
      bottom: simulatedTop + 500,
      left: 0,
      right: 1000,
      width: 1000,
      height: 500,
      x: 0,
      y: simulatedTop,
      toJSON: () => ({}),
    }))

    // 表格顶部在视口内时收起不触发滚动。
    const toggleBtn = screen.getByRole('button', { name: 'Show all 15 models' })
    await user.click(toggleBtn)
    await user.click(toggleBtn)
    expect(scrollIntoView).not.toHaveBeenCalled()

    // 表格顶部已滚出视口上方时，收起使用平滑滚动将表头滚回视口顶部。
    await user.click(toggleBtn)
    simulatedTop = -420
    await user.click(toggleBtn)
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
    expect(scrollIntoView).toHaveBeenLastCalledWith({ behavior: 'smooth', block: 'start' })

    // 开启「减少动画」时收起不使用平滑滚动。
    reducedMotion = true
    await user.click(toggleBtn)
    simulatedTop = -360
    await user.click(toggleBtn)
    expect(scrollIntoView).toHaveBeenCalledTimes(2)
    expect(scrollIntoView).toHaveBeenLastCalledWith({ behavior: 'auto', block: 'start' })
  })

  it('shows grouped dollars and cents in daily costs, period totals and donut tooltips', () => {
    const overview = makeOverviewFixture()
    overview.days.cost = [null, '800000.00', '1234567.89', '1000000.01']
    const models = makeModelsFixture('day', 'cost')
    models.models[0].cost = '1234567.89'
    const state = { loading: false, error: null, onRetry: vi.fn() }
    render(<>
      <KpiSection overview={overview} generatedAt={overview.generated_at} {...state} />
      <PeriodShareSection models={models} rankBy="cost" {...state} />
    </>)
    expect(screen.getByText('$1,234,567.89')).toHaveAttribute('title', '$1,234,567.89 USD')
    const todayCost = screen.getByText('$1,000,000.01')
    expect(todayCost).toBeVisible()
    expect(todayCost).toHaveAttribute('title', '$1,000,000.01 USD')
    expect(todayCost.closest('.insights-kpi-today')).toHaveTextContent('Today (in progress): $1,000,000.01')
    expect(screen.getByText('$1,234,597.89')).toBeVisible()
    const { tooltip } = chartMocks.doughnutCalls.at(-1)!.options.plugins as {
      tooltip: { backgroundColor: string; callbacks: { label: (item: { dataIndex: number }) => string } }
    }
    expect(tooltip.backgroundColor).toBe('#18181b')
    expect(tooltip.callbacks.label({ dataIndex: 0 })).toContain('$1,234,567.89')
  })

  it('displays <0.1% for tiny positive shares in period share legend and donut tooltip', async () => {
    const tinyModels: ModelsResponse = {
      generated_at: '2026-12-02T12:30:00Z',
      today: '2026-12-02',
      data_since: '2026-12-01',
      granularity: 'day',
      top: '10',
      rank_by: 'tokens',
      cost_basis: 'current_catalog',
      starts: ['2026-12-01', '2026-12-02'],
      partial: [false, true],
      final: [false, false],
      total: makeColumnar(2, { total_tokens: ['1000000', '0'] }),
      series: [
        { model: 'model-major', ...makeColumnar(2, { total_tokens: ['999476', '0'] }) },
        { model: 'model-minor', ...makeColumnar(2, { total_tokens: ['500', '0'] }) },
        { model: 'model-trace', ...makeColumnar(2, { total_tokens: ['24', '0'] }) },
      ],
      other: makeColumnar(2),
      models: [
        {
          model: 'model-major',
          current: makeSummary({ total_tokens: '999476', request_count: '100' }),
          current_complete: null,
          previous: null,
          first_seen: '2026-11-01',
          cost: null,
          cache_savings: null,
        },
        {
          model: 'model-minor',
          current: makeSummary({ total_tokens: '500', request_count: '1' }),
          current_complete: null,
          previous: null,
          first_seen: '2026-11-01',
          cost: null,
          cache_savings: null,
        },
        {
          model: 'model-trace',
          current: makeSummary({ total_tokens: '24', request_count: '1' }),
          current_complete: null,
          previous: null,
          first_seen: '2026-11-01',
          cost: null,
          cache_savings: null,
        },
      ],
    }

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/v1/admin/session')) {
        return Promise.resolve(jsonResponse({ enabled: false, authenticated: false }))
      }
      if (url.includes('/v1/insights/overview')) {
        return Promise.resolve(jsonResponse(makeOverviewFixture()))
      }
      return Promise.resolve(jsonResponse(tinyModels))
    }))

    renderInsights()
    const shareTitle = await screen.findByRole('heading', { name: 'Period Share' })
    const shareCard = shareTitle.closest('.insights-share-card') as HTMLElement

    const legendItems = await within(shareCard).findAllByRole('listitem')
    expect(legendItems.map((el) => el.textContent)).toEqual([
      'model-major99.9%',
      'model-minor<0.1%',
      'model-trace<0.1%',
    ])

    const donutCall = chartMocks.doughnutCalls.at(-1)!
    const labelCb = (
      donutCall.options.plugins as {
        tooltip: { callbacks: { label: (item: { dataIndex: number }) => string } }
      }
    ).tooltip.callbacks.label
    expect(donutCall.data.labels).toEqual(['model-major', 'model-minor', 'model-trace'])
    expect(labelCb({ dataIndex: 0 }).trim()).toBe('999.48 K (99.9%)')
    expect(labelCb({ dataIndex: 1 })).toContain('(<0.1%)')
    expect(labelCb({ dataIndex: 2 })).toContain('(<0.1%)')
  })

  it('keeps grouped savings amounts intact and updates the read share when the period changes', () => {
    const day = makeModelsFixture('day')
    day.models[0].cache_savings = '1000000.00'
    day.models[1].cache_savings = '200000.03'
    const state = { loading: false, error: null, onRetry: vi.fn() }
    const { rerender } = render(<TokenProfileSection models={day} granularity="day" {...state} />)
    expect(screen.getByText('$1,200,000.03')).toHaveAttribute('title', '$1,200,000.03 USD')
    expect(screen.getByText('28.0%')).toBeVisible()

    const week = makeModelsFixture('week')
    week.models = [{
      ...week.models[0],
      current: makeSummary({ total_tokens: '100000', input_tokens: '60000', cache_read_tokens: '1', cache_write_tokens: '20000' }),
    }]
    rerender(<TokenProfileSection models={week} granularity="week" {...state} />)
    expect(screen.getByText('100.00 K')).toHaveAttribute('title', '100,000')
    expect(screen.getByText('<0.1%')).toBeVisible()
    expect(screen.queryByText('28.0%')).not.toBeInTheDocument()
  })

  it('shows dash with hint dot when all models lack cache pricing, and omits the dot when all models are priced', async () => {
    const user = userEvent.setup()
    const allMissingFixture = makeModelsFixture('day', 'tokens')
    allMissingFixture.models = allMissingFixture.models.map((item) => ({ ...item, cache_savings: null }))

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/v1/admin/session')) {
        return Promise.resolve(jsonResponse({ enabled: false, authenticated: false }))
      }
      if (url.includes('/v1/insights/overview')) {
        return Promise.resolve(jsonResponse(makeOverviewFixture()))
      }
      return Promise.resolve(jsonResponse(allMissingFixture))
    }))

    const { unmount } = renderInsights()
    const savingsCard = screen.getByRole('heading', { name: 'Cache Read Savings (est.)' }).closest('.insights-savings-card') as HTMLElement
    expect(await within(savingsCard).findByText('—')).toBeVisible()
    expect(within(savingsCard).getByText('No savings estimate to show for this period.')).toBeVisible()
    expect(within(savingsCard).getByText('280.00 K')).toBeVisible()
    expect(within(savingsCard).getByText('1.00 M')).toBeVisible()
    expect(within(savingsCard).getByText('28.0%')).toBeVisible()
    expect(within(savingsCard).queryByRole('heading', { name: 'Top savers' })).not.toBeInTheDocument()
    expect(within(savingsCard).queryByRole('listitem')).not.toBeInTheDocument()
    const hintBtn = within(savingsCard).getByRole('button', {
      name: 'Savings exclude 3 models missing cache pricing',
    })
    const tooltip = within(savingsCard).getByRole('tooltip')
    expect(tooltip).toHaveTextContent('Savings exclude 3 models missing cache pricing')
    expect(tooltip).not.toHaveClass('is-open')

    // 点击/触屏轻点小圆点展开说明，按 Esc 收起。
    await user.click(hintBtn)
    expect(hintBtn).toHaveAttribute('aria-expanded', 'true')
    expect(tooltip).toHaveClass('is-open')
    await user.keyboard('{Escape}')
    expect(hintBtn).toHaveAttribute('aria-expanded', 'false')
    expect(tooltip).not.toHaveClass('is-open')

    unmount()
    clearInsightsCache()

    // 7 个模型中 6 个正向、1 个为 0：仅显示排名前 5，且按金额降序、条宽等于占全量百分比，无缺价圆点。
    const manyPricedFixture = makeModelsFixture('day', 'tokens')
    manyPricedFixture.series = [
      { model: 'model-s1', ...makeColumnar(4) },
      { model: 'model-s2', ...makeColumnar(4) },
    ]
    const usage = (total: string, read: string) =>
      makeSummary({ total_tokens: total, input_tokens: total, cache_read_tokens: read })
    manyPricedFixture.models = [
      { model: 'model-s2', current: usage('100', '60'), current_complete: null, previous: null, first_seen: '2026-11-30', cost: '10.00', cache_savings: '80.00' },
      { model: 'model-s1', current: usage('200', '120'), current_complete: null, previous: null, first_seen: '2026-11-30', cost: '20.00', cache_savings: '50.00' },
      { model: 'model-s3', current: usage('80', '40'), current_complete: null, previous: null, first_seen: '2026-11-30', cost: '8.00', cache_savings: '40.00' },
      { model: 'model-s4', current: usage('60', '30'), current_complete: null, previous: null, first_seen: '2026-11-30', cost: '6.00', cache_savings: '15.00' },
      { model: 'model-s5', current: usage('40', '20'), current_complete: null, previous: null, first_seen: '2026-11-30', cost: '4.00', cache_savings: '10.00' },
      { model: 'model-s6', current: usage('20', '10'), current_complete: null, previous: null, first_seen: '2026-11-30', cost: '2.00', cache_savings: '5.00' },
      { model: 'model-zero', current: usage('10', '0'), current_complete: null, previous: null, first_seen: '2026-11-30', cost: '1.00', cache_savings: '0.00' },
    ]
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/v1/admin/session')) {
        return Promise.resolve(jsonResponse({ enabled: false, authenticated: false }))
      }
      if (url.includes('/v1/insights/overview')) {
        return Promise.resolve(jsonResponse(makeOverviewFixture()))
      }
      return Promise.resolve(jsonResponse(manyPricedFixture))
    }))

    renderInsights()
    const pricedCard = screen.getByRole('heading', { name: 'Cache Read Savings (est.)' }).closest('.insights-savings-card') as HTMLElement
    expect(await within(pricedCard).findByText('$200.00')).toHaveAttribute('title', '$200.00 USD')
    expect(within(pricedCard).getByText('280')).toBeVisible()
    expect(within(pricedCard).getByText('510')).toBeVisible()
    expect(within(pricedCard).getByText('54.9%')).toBeVisible()
    expect(within(pricedCard).queryByRole('tooltip')).not.toBeInTheDocument()
    expect(pricedCard.querySelector('.insights-savings-hint-btn')).toBeNull()

    const topItems = within(pricedCard).getAllByRole('listitem')
    expect(topItems).toHaveLength(5)
    // 5 个条目时行间距拉开，填满与左侧等高的卡片。
    expect(pricedCard.querySelector('.insights-top-savers-list')).toHaveClass('insights-top-savers-list--spread')
    expect(topItems.map((el) => el.querySelector('.insights-top-saver-name')?.textContent)).toEqual([
      'model-s2',
      'model-s1',
      'model-s3',
      'model-s4',
      'model-s5',
    ])
    expect(topItems[0]).toHaveTextContent('$80.00')
    expect(topItems[0]).toHaveTextContent('40.0%')
    expect(within(topItems[0]).getByRole('img', { name: 'Other' })).toHaveAttribute('src', expect.stringContaining('/other.svg'))
    expect(topItems[0].querySelector('.insights-top-saver-fill')).toHaveStyle({ width: '40%', backgroundColor: '#f05228' })
    expect(topItems[1].querySelector('.insights-top-saver-fill')).toHaveStyle({ width: '25%', backgroundColor: '#7c3aed' })
    expect(topItems[2].querySelector('.insights-top-saver-fill')).toHaveStyle({ backgroundColor: '#94a3b8' })
    expect(within(pricedCard).queryByText('model-s6')).not.toBeInTheDocument()
    expect(within(pricedCard).queryByText('model-zero')).not.toBeInTheDocument()
  })

  it('renders sections in KPI -> charts -> token profile -> model rankings order', async () => {
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/v1/admin/session')) {
        return Promise.resolve(jsonResponse({ enabled: false, authenticated: false }))
      }
      if (url.includes('/v1/insights/overview')) {
        return Promise.resolve(jsonResponse(makeOverviewFixture()))
      }
      if (url.includes('/v1/insights/models')) {
        return Promise.resolve(jsonResponse(makeModelsFixture('day', 'tokens')))
      }
      return Promise.resolve(jsonResponse({}, 404))
    }))

    const { container } = renderInsights()
    const rankingTable = await screen.findByRole('table')

    const main = container.querySelector('#insights-main') as HTMLElement
    const masthead = main.querySelector('.insights-masthead') as HTMLElement
    const kpiSection = screen.getByRole('region', { name: 'Daily overview KPIs' })
    const chartsGrid = screen.getByRole('heading', { name: 'Top Models' }).closest('.insights-charts-grid') as HTMLElement
    const profileSection = screen.getByRole('heading', { name: 'Token Profile' }).closest('.insights-composition-grid') as HTMLElement
    const rankingSection = screen.getByRole('heading', { name: 'Model Rankings' }).closest('.insights-ranking-card') as HTMLElement

    expect(within(chartsGrid).getByRole('heading', { name: 'Period Share' })).toBeVisible()
    expect(within(profileSection).getByRole('heading', { name: 'Cache Read Savings (est.)' })).toBeVisible()
    expect(Array.from(main.children)).toEqual([
      masthead,
      kpiSection,
      chartsGrid,
      profileSection,
      rankingSection,
    ])
    expect(
      profileSection.compareDocumentPosition(rankingSection) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()

    const hintBtn = within(profileSection).getByRole('button', {
      name: 'Savings exclude 2 models missing cache pricing',
    })
    expect(
      hintBtn.compareDocumentPosition(rankingTable) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  it('controls savings hint visibility solely via open state across click, Escape, keyboard focus, hover, touch, and outside click', async () => {
    const user = userEvent.setup()
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/v1/admin/session')) {
        return Promise.resolve(jsonResponse({ enabled: false, authenticated: false }))
      }
      if (url.includes('/v1/insights/overview')) {
        return Promise.resolve(jsonResponse(makeOverviewFixture()))
      }
      if (url.includes('/v1/insights/models')) {
        return Promise.resolve(jsonResponse(makeModelsFixture('day', 'tokens')))
      }
      return Promise.resolve(jsonResponse({}, 404))
    }))

    renderInsights()
    const savingsHeading = await screen.findByRole('heading', { name: 'Cache Read Savings (est.)' })
    const savingsCard = savingsHeading.closest('.insights-savings-card') as HTMLElement
    const hintBtn = await within(savingsCard).findByRole('button', {
      name: 'Savings exclude 2 models missing cache pricing',
    })
    const tooltip = within(savingsCard).getByRole('tooltip')

    expect(tooltip).not.toHaveClass('is-open')
    expect(hintBtn).toHaveAttribute('aria-expanded', 'false')

    // 1. 点击打开后按 Esc 关闭，且焦点留在按钮上时保持关闭。
    await user.click(hintBtn)
    expect(tooltip).toHaveClass('is-open')
    expect(hintBtn).toHaveAttribute('aria-expanded', 'true')
    expect(hintBtn).toHaveFocus()

    await user.keyboard('{Escape}')
    expect(tooltip).not.toHaveClass('is-open')
    expect(hintBtn).toHaveAttribute('aria-expanded', 'false')
    expect(hintBtn).toHaveFocus()

    // 2. 再次点击打开，再点一次关闭。
    await user.click(hintBtn)
    expect(tooltip).toHaveClass('is-open')
    await user.click(hintBtn)
    expect(tooltip).not.toHaveClass('is-open')

    // 3. 点击外部关闭。
    await user.click(hintBtn)
    expect(tooltip).toHaveClass('is-open')
    await user.click(savingsHeading)
    expect(tooltip).not.toHaveClass('is-open')

    // 4. 键盘聚焦打开，按 Esc 关闭且失焦后保持关闭。
    fireEvent.blur(hintBtn)
    act(() => {
      hintBtn.focus()
    })
    expect(hintBtn).toHaveFocus()
    expect(tooltip).toHaveClass('is-open')
    await user.keyboard('{Escape}')
    expect(tooltip).not.toHaveClass('is-open')
    expect(hintBtn).toHaveFocus()
    fireEvent.blur(hintBtn)
    expect(tooltip).not.toHaveClass('is-open')

    // 5. 鼠标指针移入打开、移出关闭；触屏指针移入不触发，轻点不会因聚焦+点击重复切换。
    fireEvent.pointerEnter(hintBtn, { pointerType: 'mouse' })
    expect(tooltip).toHaveClass('is-open')
    fireEvent.pointerLeave(hintBtn, { pointerType: 'mouse' })
    expect(tooltip).not.toHaveClass('is-open')

    fireEvent.pointerEnter(hintBtn, { pointerType: 'touch' })
    expect(tooltip).not.toHaveClass('is-open')
    fireEvent.pointerDown(hintBtn, { pointerType: 'touch' })
    fireEvent.focus(hintBtn)
    fireEvent.click(hintBtn)
    expect(tooltip).toHaveClass('is-open')
    fireEvent.pointerDown(hintBtn, { pointerType: 'touch' })
    fireEvent.click(hintBtn)
    expect(tooltip).not.toHaveClass('is-open')
  })

  it.each([
    ['9', '2', '4.5', '4.5'],
    ['524', '1', '524', '524'],
    ['129258', '1', '129.26 K', '129,258'],
  ] as const)(
    'matches Avg Tokens / Request card text and hover title for %s tokens / %s requests',
    async (totalTokens, requestCount, expectedText, expectedTitle) => {
      const fixture = makeModelsFixture('day', 'tokens')
      fixture.starts = ['2026-12-01', '2026-12-02']
      fixture.partial = [false, true]
      fixture.final = [false, false]
      fixture.total = makeColumnar(2, {
        total_tokens: [totalTokens, '0'],
        request_count: [requestCount, '0'],
      })
      fixture.models = [{
        ...fixture.models[0],
        current: makeSummary({ total_tokens: totalTokens, request_count: requestCount }),
      }]
      fixture.series = []
      fixture.other = makeColumnar(2)

      vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/v1/admin/session')) {
          return Promise.resolve(jsonResponse({ enabled: false, authenticated: false }))
        }
        if (url.includes('/v1/insights/overview')) {
          return Promise.resolve(jsonResponse(makeOverviewFixture()))
        }
        return Promise.resolve(jsonResponse(fixture))
      }))

      renderInsights()
      const profileHeading = await screen.findByRole('heading', { name: 'Token Profile' })
      const profileCard = profileHeading.closest('.insights-profile-card') as HTMLElement
      await within(profileCard).findByText(expectedText)
      const avgTile = profileCard.querySelector('[data-profile-metric="avgTokensPerRequest"]') as HTMLElement
      const valueEl = avgTile.querySelector('.insights-profile-value') as HTMLElement
      expect(valueEl).toHaveTextContent(expectedText)
      expect(valueEl).toHaveAttribute('title', expectedTitle)
    },
  )
})
