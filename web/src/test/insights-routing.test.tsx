import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useEffect, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import RootApp from '../RootApp'
import { clearInsightsCache } from '../insights/cache'
import { navigate } from '../navigation'

const insightsSpy = vi.hoisted(() => ({
  mounts: 0,
  unmounts: 0,
}))

vi.mock('../insights/InsightsApp', async () => {
  const { SiteHeader } = await import('../components/SiteHeader')
  return {
    default: function StubInsightsApp({ active = true }: { active?: boolean }) {
      const [counter, setCounter] = useState(0)
      useEffect(() => {
        insightsSpy.mounts += 1
        return () => { insightsSpy.unmounts += 1 }
      }, [])
      return (
        <div className="app-shell insights-shell" data-active={String(active)}>
          <SiteHeader current="insights" board="usage" />
          <main id="insights-main">
            <h1 id="insights-title">Insights</h1>
            <button type="button" onClick={() => setCounter((n) => n + 1)}>
              Counter: {counter}
            </button>
          </main>
        </div>
      )
    },
  }
})

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const emptyBoard = { board: 'usage', period: 'today', start: '2026-12-01', end: '2026-12-02', generated_at: '2026-12-01T12:00:00Z', entries: [] }
const catalog = { default_avatar_id: 1, avatars: [{ avatar_id: 1, path: 'images/001.webp' }] }

afterEach(() => {
  insightsSpy.mounts = 0
  insightsSpy.unmounts = 0
  clearInsightsCache()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  window.history.replaceState({}, '', '/')
})

describe('insights routing and state retention', () => {
  it('does not mount Insights on initial leaderboard visit, then mounts once and keeps state when hidden', async () => {
    const fetcher = vi.fn((path: RequestInfo | URL) => {
      const url = String(path)
      if (url.includes('/admin/session')) return Promise.resolve(json({ enabled: true, authenticated: false }))
      if (url.includes('avatars')) return Promise.resolve(json(catalog))
      return Promise.resolve(json(emptyBoard))
    })
    vi.stubGlobal('fetch', fetcher)
    const user = userEvent.setup()

    render(<RootApp />)
    await screen.findByRole('heading', { name: 'Today · Token Usage' })
    expect(insightsSpy.mounts).toBe(0)

    const initialNav = screen.getByRole('navigation', { name: 'Page navigation' })
    expect(within(initialNav).getByRole('link', { name: 'Leaderboards' })).toHaveAttribute('aria-current', 'page')
    expect(within(initialNav).getByRole('link', { name: 'Leaderboards' })).toHaveAttribute('href', '#ranking')
    expect(within(initialNav).getByRole('link', { name: 'Insights' })).not.toHaveAttribute('aria-current')

    await user.click(within(initialNav).getByRole('link', { name: 'Insights' }))
    expect(await screen.findByRole('heading', { name: 'Insights' })).toBeVisible()
    expect(window.location.pathname).toBe('/insights')
    expect(insightsSpy.mounts).toBe(1)

    // DOM IDs across hidden leaderboard shell and visible Insights shell must remain unique.
    const ids = Array.from(document.querySelectorAll('[id]')).map((node) => node.id)
    expect(new Set(ids).size).toBe(ids.length)

    const insightsNav = screen.getByRole('navigation', { name: 'Page navigation' })
    expect(within(insightsNav).getAllByRole('link').map((link) => link.textContent)).toEqual(['Leaderboards', 'Insights', 'Sign in'])
    expect(within(insightsNav).getByRole('link', { name: 'Insights' })).toHaveAttribute('aria-current', 'page')
    expect(within(insightsNav).getByRole('link', { name: 'Leaderboards' })).not.toHaveAttribute('aria-current')
    expect(within(insightsNav).getByRole('link', { name: 'Leaderboards' })).toHaveAttribute('href', '/')

    await user.click(screen.getByRole('button', { name: 'Counter: 0' }))
    expect(screen.getByRole('button', { name: 'Counter: 1' })).toBeVisible()

    // Navigate back to Leaderboards: Insights remains mounted in hidden container.
    await user.click(within(insightsNav).getByRole('link', { name: 'Leaderboards' }))
    expect(await screen.findByRole('heading', { name: 'Today · Token Usage' })).toBeVisible()
    expect(window.location.pathname).toBe('/')
    expect(insightsSpy.unmounts).toBe(0)

    // Return to Insights: preserved state without remounting.
    const returnNav = screen.getByRole('navigation', { name: 'Page navigation' })
    expect(within(returnNav).getByRole('link', { name: 'Leaderboards' })).toHaveAttribute('href', '#ranking')
    expect(within(returnNav).getByRole('link', { name: 'Leaderboards' })).toHaveAttribute('aria-current', 'page')
    await user.click(within(returnNav).getByRole('link', { name: 'Insights' }))
    expect(await screen.findByRole('button', { name: 'Counter: 1' })).toBeVisible()
    expect(insightsSpy.mounts).toBe(1)
  })

  it('mounts Insights directly on /insights without fetching hidden public leaderboards', async () => {
    const fetcher = vi.fn((path: RequestInfo | URL) => {
      const url = String(path)
      if (url.includes('/admin/session')) return Promise.resolve(json({ enabled: false, authenticated: false }))
      return Promise.resolve(json(emptyBoard))
    })
    vi.stubGlobal('fetch', fetcher)
    window.history.replaceState({}, '', '/insights/')

    render(<RootApp />)
    expect(await screen.findByRole('heading', { name: 'Insights' })).toBeVisible()
    await waitFor(() => expect(window.location.pathname).toBe('/insights'))
    expect(fetcher.mock.calls.map(([path]) => String(path))).toEqual(['/v1/admin/session'])
  })

  it('preserves per-route scroll positions and animates only on cross-route transitions', async () => {
    const fetcher = vi.fn((path: RequestInfo | URL) => {
      const url = String(path)
      if (url.includes('/admin/session')) return Promise.resolve(json({ enabled: false, authenticated: false }))
      if (url.includes('avatars')) return Promise.resolve(json(catalog))
      return Promise.resolve(json(emptyBoard))
    })
    vi.stubGlobal('fetch', fetcher)

    const cancel = vi.fn()
    const animateSpy = vi.fn(() => ({ cancel } as unknown as Animation))
    const prevAnimate = HTMLElement.prototype.animate
    HTMLElement.prototype.animate = animateSpy

    const scrollSnapshots: Array<{ options: ScrollToOptions; leaderboardsHidden: boolean; insightsHidden: boolean | null }> = []
    const scrollToSpy = vi.fn((options: ScrollToOptions) => {
      const lbView = document.querySelector('#main')?.closest('.route-view')
      const insView = document.querySelector('#insights-main')?.closest('.route-view')
      scrollSnapshots.push({
        options,
        leaderboardsHidden: Boolean(lbView?.hasAttribute('hidden')),
        insightsHidden: insView ? insView.hasAttribute('hidden') : null,
      })
    })
    const prevScrollingElement = Object.getOwnPropertyDescriptor(document, 'scrollingElement')
    Object.defineProperty(document, 'scrollingElement', {
      value: { scrollTo: scrollToSpy },
      configurable: true,
    })

    let currentScrollY = 420
    const prevScrollY = Object.getOwnPropertyDescriptor(window, 'scrollY')
    Object.defineProperty(window, 'scrollY', {
      get: () => currentScrollY,
      configurable: true,
    })

    try {
      render(<RootApp />)
      await screen.findByRole('heading', { name: 'Today · Token Usage' })
      // 首屏冷启动不触发入场过渡，保证零 LCP 延迟。
      expect(animateSpy).not.toHaveBeenCalled()

      act(() => navigate('/insights'))
      expect(await screen.findByRole('heading', { name: 'Insights' })).toBeVisible()
      expect(scrollSnapshots.at(-1)).toEqual({
        options: { top: 0, behavior: 'instant' },
        leaderboardsHidden: true,
        insightsHidden: false,
      })
      expect(animateSpy).toHaveBeenCalledTimes(1)

      currentScrollY = 180
      act(() => navigate('/'))
      // 返回更长的排行榜页时，scrollTo 必须在目标路由可见后执行，避免被切出前的较短页面高度截断。
      expect(scrollSnapshots.at(-1)).toEqual({
        options: { top: 420, behavior: 'instant' },
        leaderboardsHidden: false,
        insightsHidden: true,
      })
      expect(animateSpy).toHaveBeenCalledTimes(2)

      currentScrollY = 0
      act(() => navigate('/insights'))
      expect(scrollSnapshots.at(-1)).toEqual({
        options: { top: 180, behavior: 'instant' },
        leaderboardsHidden: true,
        insightsHidden: false,
      })
    } finally {
      HTMLElement.prototype.animate = prevAnimate
      if (prevScrollingElement) Object.defineProperty(document, 'scrollingElement', prevScrollingElement)
      else delete (document as unknown as Record<string, unknown>).scrollingElement
      if (prevScrollY) Object.defineProperty(window, 'scrollY', prevScrollY)
    }
  })

  it('prefetches Insights overview and models only after sustained hover on the Insights link', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const fetcher = vi.fn((path: RequestInfo | URL) => {
        const url = String(path)
        if (url.includes('/admin/session')) return Promise.resolve(json({ enabled: false, authenticated: false }))
        if (url.includes('avatars')) return Promise.resolve(json(catalog))
        return Promise.resolve(json(emptyBoard))
      })
      vi.stubGlobal('fetch', fetcher)

      render(<RootApp />)
      await screen.findByRole('heading', { name: 'Today · Token Usage' })
      const insightsLink = within(screen.getByRole('navigation', { name: 'Page navigation' })).getByRole('link', { name: 'Insights' })

      // 快速划过导航链接不发请求。
      fireEvent.pointerEnter(insightsLink)
      await act(async () => { await vi.advanceTimersByTimeAsync(30) })
      fireEvent.pointerLeave(insightsLink)
      await act(async () => { await vi.advanceTimersByTimeAsync(100) })
      expect(fetcher.mock.calls.some(([p]) => String(p).includes('/v1/insights/'))).toBe(false)

      // 悬停超过防抖阈值后静默预热洞察首屏数据。
      fireEvent.pointerEnter(insightsLink)
      await act(async () => { await vi.advanceTimersByTimeAsync(80) })
      const insightsUrls = fetcher.mock.calls.map(([p]) => String(p)).filter((u) => u.includes('/v1/insights/'))
      expect(insightsUrls).toContain('/v1/insights/overview')
      expect(insightsUrls.some((u) => u.startsWith('/v1/insights/models?'))).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})
