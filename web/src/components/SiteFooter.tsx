import type { Board } from '../api/leaderboards'
import { useI18n } from '../i18n'
import { GitHubIcon } from './Brand'

const GITHUB_REPOSITORY_URL = 'https://github.com/router-for-me/cpa-usage-ranking'
const LICENSE_URL = `${GITHUB_REPOSITORY_URL}/blob/main/LICENSE`

export function SiteFooter({ board }: { board?: Board }) {
  const { m } = useI18n()
  return (
    <footer className="site-footer page-width" data-board={board}>
      <div className="footer-left">
        <span className="footer-brand">
          <img className="project-icon" src="/assets/brand/logo.svg" width="13" height="13" alt="" />
          <span>© 2026 CPA Usage Ranking</span>
        </span>
        <span className="footer-sep" aria-hidden="true">·</span>
        <span className="footer-tagline">{m.footer.tagline}</span>
      </div>
      <div className="footer-links">
        <a className="footer-license" href={LICENSE_URL} target="_blank" rel="noreferrer">License</a>
        <a className="footer-github" href={GITHUB_REPOSITORY_URL} target="_blank" rel="noreferrer" aria-label={m.footer.githubAria}>
          <GitHubIcon />
        </a>
      </div>
    </footer>
  )
}
