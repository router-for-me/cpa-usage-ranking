import { SiteFooter } from '../components/SiteFooter'
import { SiteHeader } from '../components/SiteHeader'
import { BOARD_ORDER } from '../leaderboardLabels'
import { useI18n } from '../i18n'
import '../styles/app.css'

export default function InsightsApp({ active = true }: { active?: boolean }) {
  const { m } = useI18n()

  return (
    <div className="app-shell insights-shell" data-active={active ? 'true' : 'false'}>
      <div className="aurora-canvas" aria-hidden="true">
        <span className="aurora-orb aurora-orb--1" />
        <span className="aurora-orb aurora-orb--2" />
        <span className="aurora-orb aurora-orb--3" />
        <span className="aurora-grid" />
      </div>

      <SiteHeader current="insights" board="usage" />

      <main id="insights-main" className="page-width insights-main">
        <section className="insights-masthead" aria-labelledby="insights-title">
          <div className="eyebrow-row">
            <span className="prism-dots" aria-hidden="true">
              {BOARD_ORDER.map((item) => (
                <span key={item} className={`prism-dot prism-dot--${item}`} />
              ))}
            </span>
            <p className="eyebrow">{m.insights.eyebrow}</p>
          </div>
          <h1 id="insights-title">{m.insights.title}</h1>
        </section>
      </main>

      <SiteFooter board="usage" />
    </div>
  )
}
