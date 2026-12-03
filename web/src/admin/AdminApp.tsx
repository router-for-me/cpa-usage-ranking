import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type PointerEvent, type RefObject } from 'react'
import { formatLocalizedError, useI18n } from '../i18n'
import { Leaderboards } from './Leaderboards'
import { AdminError, adminRequest, csrfRequest, jsonRequest, type AdminSession } from './api'
import { Link } from '../Link'
import { navigate, usePathname } from '../navigation'
import { useSession } from './useSession'
import { Accounts } from './Accounts'
import { Users } from './Users'
import { SiteFooter } from '../components/SiteFooter'
import { SiteHeader } from '../components/SiteHeader'
import '../styles/app.css'
import './admin.css'

type GliderRect = { x: number; y: number; w: number; h: number; ready: boolean; animate: boolean }

function useDockGlider(containerRef: RefObject<HTMLElement | null>, activeKey: string) {
  const [rect, setRect] = useState<GliderRect>({ x: 0, y: 0, w: 0, h: 0, ready: false, animate: false })
  const prevKeyRef = useRef<string | null>(null)
  const lastWidthRef = useRef<number>(0)
  useLayoutEffect(() => {
    const container = containerRef.current
    if (!container) return
    const keyChanged = prevKeyRef.current !== null && prevKeyRef.current !== activeKey
    prevKeyRef.current = activeKey
    const measure = (reason: 'effect' | 'observer' | 'window-resize') => {
      const target = container.querySelector<HTMLElement>('[aria-current="page"]')
      if (!target || target.offsetWidth === 0 || target.offsetHeight === 0) {
        setRect((prev) => (prev.ready ? { ...prev, ready: false, animate: false } : prev))
        return
      }
      const containerWidth = container.clientWidth
      const widthChanged = lastWidthRef.current !== 0 && Math.abs(containerWidth - lastWidthRef.current) > 1
      lastWidthRef.current = containerWidth
      const x = target.offsetLeft
      const y = target.offsetTop
      const w = target.offsetWidth
      const h = target.offsetHeight
      setRect((prev) => {
        const shouldAnimate = !prev.ready || reason === 'window-resize' || widthChanged
          ? false
          : reason === 'effect'
            ? keyChanged
            : prev.animate
        return prev.x === x && prev.y === y && prev.w === w && prev.h === h && prev.ready && prev.animate === shouldAnimate
          ? prev
          : { x, y, w, h, ready: true, animate: shouldAnimate }
      })
    }
    measure('effect')
    const onObserver = () => measure('observer')
    const onResize = () => measure('window-resize')
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(onObserver) : null
    if (observer) {
      observer.observe(container)
      container.querySelectorAll<HTMLElement>('a').forEach((node) => observer.observe(node))
    }
    window.addEventListener('resize', onResize)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', onResize)
    }
  }, [containerRef, activeKey])
  return rect
}

function handleSpotlightMove(event: PointerEvent<HTMLElement>) {
  const bounds = event.currentTarget.getBoundingClientRect()
  event.currentTarget.style.setProperty('--spot-x', `${(event.clientX - bounds.left).toFixed(1)}px`)
  event.currentTarget.style.setProperty('--spot-y', `${(event.clientY - bounds.top).toFixed(1)}px`)
  event.currentTarget.dataset.spotActive = 'true'
}

function handleSpotlightLeave(event: PointerEvent<HTMLElement>) {
  delete event.currentTarget.dataset.spotActive
}

function Login() {
  const { locale, m } = useI18n()
  const { accept } = useSession()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const errorMessage = error == null ? '' : formatLocalizedError(error, (msg) => msg.admin.errors.network, locale)
  const errorRef = useRef<HTMLParagraphElement>(null)
  const [showPassword, setShowPassword] = useState(false)
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const form = new FormData(event.currentTarget)
    setBusy(true); setError(null)
    try {
      const value = await adminRequest<AdminSession>('session', jsonRequest('POST', { username: form.get('username'), password: form.get('password') }))
      accept(value)
      navigate('/admin/leaderboards', true)
    } catch (err) { setError(err ?? true); setBusy(false) }
  }
  useEffect(() => { if (error != null) errorRef.current?.focus() }, [error])
  return <section
    className="admin-card admin-spotlight admin-login"
    aria-labelledby="login-title"
    onPointerMove={handleSpotlightMove}
    onPointerLeave={handleSpotlightLeave}
  >
    <div className="admin-login-header">
      <span className="admin-vault-emblem" aria-hidden="true">
        <svg viewBox="0 0 18 18" width="16" height="16" fill="none" focusable="false">
          <path d="M9 1.75L15 4.2V8.8C15 12.45 12.45 15.15 9 16.25C5.55 15.15 3 12.45 3 8.8V4.2L9 1.75Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
          <circle cx="9" cy="8.4" r="1.65" stroke="currentColor" strokeWidth="1.4" />
          <path d="M9 10.05V12.3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        </svg>
      </span>
      <span className="admin-prism-dots" aria-hidden="true"><i /><i /><i /><i /><i /></span>
      <p className="eyebrow">{m.admin.loginEyebrow}</p>
    </div>
    <h1 id="login-title">{m.admin.loginTitle}</h1>
    <form onSubmit={(event) => void submit(event)} aria-busy={busy}>
      <div className="admin-field">
        <label htmlFor="username">{m.admin.usernameLabel}</label>
        <input id="username" name="username" autoComplete="username" required maxLength={64} />
      </div>
      <div className="admin-field">
        <label htmlFor="password">{m.admin.passwordLabel}</label>
        <input id="password" name="password" type={showPassword ? 'text' : 'password'} autoComplete="current-password" required maxLength={72} />
      </div>
      <label className="admin-check">
        <input type="checkbox" checked={showPassword} onChange={(event) => setShowPassword(event.target.checked)} />
        <span>{m.admin.showPassword}</span>
      </label>
      {errorMessage && <p className="admin-error" role="alert" tabIndex={-1} ref={errorRef}>{errorMessage}</p>}
      <button className="admin-button admin-button--primary" type="submit" disabled={busy}>{busy ? m.admin.signingIn : m.admin.signInButton}</button>
    </form>
  </section>
}

export default function AdminApp() {
  const { locale, m } = useI18n()
  const { session, error, refresh, accept } = useSession()
  const path = usePathname()
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<{ csrf?: string; error: unknown } | null>(null)
  const login = path === '/admin/login'
  const accounts = path === '/admin/accounts'
  const users = path === '/admin/users'
  const activeTab = accounts ? 'accounts' : users ? 'users' : 'leaderboards'
  const visibleActionError = actionError && actionError.csrf === session?.csrf_token
    ? formatLocalizedError(actionError.error, (msg) => msg.admin.errors.network, locale)
    : ''
  const main = useRef<HTMLElement>(null)
  const navRef = useRef<HTMLElement>(null)
  const navGlider = useDockGlider(navRef, `${activeTab}:${locale}:${Boolean(session?.user?.owner)}:${Boolean(session?.authenticated)}`)
  useEffect(() => { main.current?.focus({ preventScroll: true }) }, [path])
  useEffect(() => {
    if (session?.enabled && !session.authenticated && !login) navigate('/admin/login', true)
    if (session?.authenticated && login) navigate('/admin/leaderboards', true)
  }, [session, login])
  async function logout() {
    if (busy) return
    const csrf = session?.csrf_token
    setBusy(true); setActionError(null)
    try { await adminRequest('session', csrfRequest('DELETE', csrf)); accept({ enabled: true, authenticated: false }); navigate('/') }
    catch (err) { if (!(err instanceof AdminError && err.status === 401)) { setActionError({ csrf, error: err ?? true }); void refresh() } }
    finally { setBusy(false) }
  }
  return <div className="app-shell admin-shell" data-admin-view={login ? 'login' : activeTab}>
    <div className="admin-aurora-canvas" aria-hidden="true">
      <span className="admin-aurora-orb admin-aurora-orb--1" />
      <span className="admin-aurora-orb admin-aurora-orb--2" />
      <span className="admin-aurora-orb admin-aurora-orb--3" />
    </div>
    <SiteHeader admin />
    <main id="admin-main" className="page-width admin-main" tabIndex={-1} ref={main}>
      {!session && !error && <div className="admin-list-placeholder" aria-hidden="true" />}
      {error && <div className="admin-card admin-state-card" role="alert"><p className="admin-error">{error}</p><button className="admin-button" type="button" onClick={() => void refresh()}>{m.admin.retrySessionButton}</button></div>}
      {session && !session.enabled && <section className="admin-card admin-state-card"><h1>{m.admin.disabledTitle}</h1><Link className="primary-link" href="/">{m.admin.backToPublic}</Link></section>}
      {session?.enabled && !session.authenticated && login && <Login />}
      {session?.authenticated && !login && <>
        <div className="admin-nav-wrap" data-active-tab={activeTab}>
          <nav className="admin-nav" ref={navRef} data-glider-ready={navGlider.ready ? 'true' : undefined} aria-label={m.admin.navAria}>
            <span
              className="admin-nav-glider"
              aria-hidden="true"
              style={{
                transform: `translate3d(${navGlider.x}px, ${navGlider.y}px, 0)`,
                width: `${navGlider.w}px`,
                height: `${navGlider.h}px`,
                opacity: navGlider.ready ? 1 : 0,
                transition: navGlider.animate ? undefined : 'none',
              }}
            />
            <Link href="/admin/leaderboards" data-admin-tab="leaderboards" aria-current={!accounts && !users ? 'page' : undefined}>
              <span className="admin-nav-dot" aria-hidden="true" />
              {m.admin.tabLeaderboards}
            </Link>
            <Link href="/admin/users" data-admin-tab="users" aria-current={users ? 'page' : undefined}>
              <span className="admin-nav-dot" aria-hidden="true" />
              {m.admin.tabUsers}
            </Link>
            {session.user?.owner && <Link href="/admin/accounts" data-admin-tab="accounts" aria-current={accounts ? 'page' : undefined}>
              <span className="admin-nav-dot" aria-hidden="true" />
              {m.admin.tabAccounts}
            </Link>}
          </nav>
          <div className="admin-identity">
            <span className="admin-user-chip"><i className="admin-user-dot" aria-hidden="true" />{session.user?.username}</span>
            <button className="logout-link" type="button" disabled={busy} onClick={() => void logout()}>{busy ? m.admin.signingOut : m.admin.signOut}</button>
          </div>
        </div>
        {visibleActionError && <p className="admin-error admin-action-alert" role="alert">{visibleActionError}</p>}
        <div className="tab-view" hidden={accounts || users}><Leaderboards active={!accounts && !users} session={session} onExpired={refresh} /></div>
        <div className="tab-view" hidden={!users}><Users active={users} session={session} onExpired={refresh} /></div>
        {session.user?.owner ? <div className="tab-view" hidden={!accounts}><Accounts active={accounts} session={session} onExpired={refresh} /></div> : accounts && <section className="admin-card admin-state-card"><h1>{m.admin.forbiddenTitle}</h1><Link className="primary-link" href="/admin/leaderboards">{m.admin.backToBoards}</Link></section>}
      </>}
    </main>
    <SiteFooter />
  </div>
}
