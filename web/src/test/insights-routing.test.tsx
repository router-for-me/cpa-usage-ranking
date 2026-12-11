import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useEffect, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import RootApp from '../RootApp'

const lazySpy = vi.hoisted(() => ({
  factoryCalls: 0,
  mounts: 0,
  unmounts: 0,
}))

vi.mock('../insights/InsightsApp', async () => {
  lazySpy.factoryCalls += 1
  const { SiteHeader } = await import('../components/SiteHeader')
  return {
    default: function StubInsightsApp({ active = true }: { active?: boolean }) {
      const [counter, setCounter] = useState(0)
      useEffect(() => {
        lazySpy.mounts += 1
        return () => { lazySpy.unmounts += 1 }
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
  lazySpy.factoryCalls = 0
  lazySpy.mounts = 0
  lazySpy.unmounts = 0
  vi.unstubAllGlobals()
  window.history.replaceState({}, '', '/')
})

describe('insights lazy routing and state retention', () => {
  it('does not load or mount Insights on initial leaderboard visit, then mounts once and keeps state when hidden', async () => {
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
    expect(lazySpy.factoryCalls).toBe(0)
    expect(lazySpy.mounts).toBe(0)

    const initialNav = screen.getByRole('navigation', { name: 'Page navigation' })
    expect(within(initialNav).getByRole('link', { name: 'Leaderboards' })).toHaveAttribute('aria-current', 'page')
    expect(within(initialNav).getByRole('link', { name: 'Leaderboards' })).toHaveAttribute('href', '#ranking')
    expect(within(initialNav).getByRole('link', { name: 'Insights' })).not.toHaveAttribute('aria-current')

    await user.click(within(initialNav).getByRole('link', { name: 'Insights' }))
    expect(await screen.findByRole('heading', { name: 'Insights' })).toBeVisible()
    expect(window.location.pathname).toBe('/insights')
    expect(lazySpy.factoryCalls).toBe(1)
    expect(lazySpy.mounts).toBe(1)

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
    expect(lazySpy.unmounts).toBe(0)

    // Return to Insights: preserved state without remounting.
    const returnNav = screen.getByRole('navigation', { name: 'Page navigation' })
    expect(within(returnNav).getByRole('link', { name: 'Leaderboards' })).toHaveAttribute('href', '#ranking')
    expect(within(returnNav).getByRole('link', { name: 'Leaderboards' })).toHaveAttribute('aria-current', 'page')
    await user.click(within(returnNav).getByRole('link', { name: 'Insights' }))
    expect(await screen.findByRole('button', { name: 'Counter: 1' })).toBeVisible()
    expect(lazySpy.mounts).toBe(1)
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
})
