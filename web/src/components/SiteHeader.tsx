import type { Board } from '../api/leaderboards'
import { AdminEntry } from '../admin/AdminEntry'
import { useI18n } from '../i18n'
import { Link } from '../Link'
import { LanguageSwitcher } from './LanguageSwitcher'
import { ThemeSwitcher } from './ThemeSwitcher'

export type SitePage = 'leaderboards' | 'insights' | 'admin'

export function SiteHeader({ admin = false, current, board }: { admin?: boolean; current?: SitePage; board?: Board }) {
  const { m } = useI18n()
  const activePage: SitePage = current ?? (admin ? 'admin' : 'leaderboards')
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
