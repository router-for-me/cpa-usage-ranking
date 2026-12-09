import type { Board } from '../api/leaderboards'
import { AdminEntry } from '../admin/AdminEntry'
import { useI18n } from '../i18n'
import { Link } from '../Link'
import { LanguageSwitcher } from './LanguageSwitcher'

export function SiteHeader({ admin = false, board }: { admin?: boolean; board?: Board }) {
  const { m } = useI18n()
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
          {admin ? (
            <Link className="brand" href="/" aria-label={m.nav.homeAria}>{brand}</Link>
          ) : (
            <a className="brand" href="#overview" aria-label={m.nav.homeAria}>{brand}</a>
          )}
          <span className="island-live-pill" aria-hidden="true">
            <span className="island-live-dot" />
            {m.nav.liveBadge}
          </span>
        </div>
        <div className="header-actions">
          <LanguageSwitcher />
          <nav aria-label={m.nav.pageNav}>
            {admin ? (
              <Link href="/">{m.nav.leaderboards}</Link>
            ) : (
              <a className="nav-current" href="#ranking" aria-current="page">{m.nav.leaderboards}</a>
            )}
            <AdminEntry current={admin} />
          </nav>
        </div>
      </div>
    </header>
  )
}
