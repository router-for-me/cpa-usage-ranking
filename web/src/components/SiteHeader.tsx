import { useCallback, useEffect, useRef } from 'react'
import type { Board } from '../api/leaderboards'
import { AdminEntry } from '../admin/AdminEntry'
import { useI18n } from '../i18n'
import { prefetchInsightsModels, prefetchInsightsOverview } from '../insights/api'
import { Link } from '../Link'
import { LanguageSwitcher } from './LanguageSwitcher'
import { ThemeSwitcher } from './ThemeSwitcher'

export type SitePage = 'leaderboards' | 'insights' | 'admin'

const INSIGHTS_HOVER_PREFETCH_MS = 65

export function SiteHeader({ admin = false, current, board }: { admin?: boolean; current?: SitePage; board?: Board }) {
  const { m } = useI18n()
  const activePage: SitePage = current ?? (admin ? 'admin' : 'leaderboards')
  const prefetchTimerRef = useRef<number | null>(null)

  const cancelInsightsPrefetch = useCallback(() => {
    if (prefetchTimerRef.current !== null) {
      window.clearTimeout(prefetchTimerRef.current)
      prefetchTimerRef.current = null
    }
  }, [])

  const scheduleInsightsPrefetch = useCallback(() => {
    if (activePage === 'insights') return
    cancelInsightsPrefetch()
    prefetchTimerRef.current = window.setTimeout(() => {
      prefetchTimerRef.current = null
      prefetchInsightsOverview()
      prefetchInsightsModels('day', 'tokens')
    }, INSIGHTS_HOVER_PREFETCH_MS)
  }, [activePage, cancelInsightsPrefetch])

  useEffect(() => cancelInsightsPrefetch, [cancelInsightsPrefetch])

  const brand = (
    <>
      <i className="brand-frame" aria-hidden="true">
        <img className="project-icon" src="/assets/brand/logo.svg" width="30" height="30" alt="" />
      </i>
      <span>CPA Usage Ranking</span>
    </>
  )
  return (
    <header className="header-wrap" data-board={board}>
      <div className="site-header page-width">
        <div className="island-brand-cluster">
          {activePage === 'leaderboards' ? (
            <a className="brand" href="#overview" aria-label={m.nav.homeAria}>{brand}</a>
          ) : (
            <Link className="brand" href="/" aria-label={m.nav.homeAria}>{brand}</Link>
          )}
          <span className="island-live-pill" aria-hidden="true">
            <span className="island-live-dot" />
            {m.nav.liveBadge}
          </span>
        </div>
        <div className="header-actions">
          <ThemeSwitcher />
          <LanguageSwitcher />
          <nav aria-label={m.nav.pageNav}>
            {activePage === 'leaderboards' ? (
              <a className="nav-current" href="#ranking" aria-current="page">
                {m.nav.leaderboards}
              </a>
            ) : (
              <Link href="/">
                {m.nav.leaderboards}
              </Link>
            )}
            <Link
              className={activePage === 'insights' ? 'nav-current' : undefined}
              aria-current={activePage === 'insights' ? 'page' : undefined}
              href="/insights"
              onPointerEnter={scheduleInsightsPrefetch}
              onPointerLeave={cancelInsightsPrefetch}
              onFocus={scheduleInsightsPrefetch}
              onBlur={cancelInsightsPrefetch}
              onClick={cancelInsightsPrefetch}
            >
              {m.nav.insights}
            </Link>
            <AdminEntry current={activePage === 'admin'} />
          </nav>
        </div>
      </div>
    </header>
  )
}
