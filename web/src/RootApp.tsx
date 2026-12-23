import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import App from './App'
import AdminApp from './admin/AdminApp'
import { SessionProvider } from './admin/SessionProvider'
import InsightsApp from './insights/InsightsApp'
import { consumePendingScrollTop, useNavigationVersion, usePathname } from './navigation'

type RouteGroup = 'leaderboards' | 'insights' | 'admin'

export default function RootApp() {
  const pathname = usePathname()
  const navVersion = useNavigationVersion()
  const admin = pathname.startsWith('/admin/')
  const insights = pathname === '/insights'
  const routeGroup: RouteGroup = admin ? 'admin' : insights ? 'insights' : 'leaderboards'

  // 洞察页代码随主包一起加载，切换时没有额外下载；首次访问 /insights 时才挂载（此前不请求洞察数据），之后切走用 hidden 保留状态。
  const [insightsMounted, setInsightsMounted] = useState(insights)
  if (insights && !insightsMounted) {
    setInsightsMounted(true)
  }

  const leaderboardsRef = useRef<HTMLDivElement | null>(null)
  const insightsRef = useRef<HTMLDivElement | null>(null)
  const adminRef = useRef<HTMLDivElement | null>(null)
  const prevGroupRef = useRef<RouteGroup | null>(null)
  const activeTransitionRef = useRef<Animation | null>(null)

  useEffect(() => {
    if (window.location.pathname !== pathname) {
      window.history.replaceState({}, '', `${pathname}${window.location.search}${window.location.hash}`)
    }
  }, [pathname])

  // 在目标路由的 hidden 切换提交到 DOM 之后、浏览器绘制之前恢复滚动位置，避免被切出前的较短页面高度截断。
  useLayoutEffect(() => {
    const top = consumePendingScrollTop()
    if (top !== null) {
      document.scrollingElement?.scrollTo?.({ top, behavior: 'instant' })
    }
  }, [pathname, navVersion])

  // 仅在跨页面切换时对正文 <main> 执行纯合成层淡入轻浮（170ms），顶栏保持纹丝不动；首屏冷启动不触发以免影响 LCP。
  useLayoutEffect(() => {
    const prev = prevGroupRef.current
    prevGroupRef.current = routeGroup
    if (prev === null || prev === routeGroup) return
    if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      return
    }
    const container = routeGroup === 'insights'
      ? insightsRef.current
      : routeGroup === 'admin'
        ? adminRef.current
        : leaderboardsRef.current
    const main = container?.querySelector<HTMLElement>('main')
    if (!main || typeof main.animate !== 'function') return
    activeTransitionRef.current?.cancel()
    const anim = main.animate(
      [
        { opacity: 0, transform: 'translate3d(0, 5px, 0)' },
        { opacity: 1, transform: 'translate3d(0, 0, 0)' },
      ],
      { duration: 170, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
    )
    activeTransitionRef.current = anim
    return () => {
      anim.cancel()
      if (activeTransitionRef.current === anim) activeTransitionRef.current = null
    }
  }, [routeGroup])

  return <SessionProvider>
    <div ref={leaderboardsRef} className="route-view" hidden={admin || insights}><App active={!admin && !insights} /></div>
    {insightsMounted && (
      <div ref={insightsRef} className="route-view" hidden={!insights}>
        <InsightsApp active={insights} />
      </div>
    )}
    {admin && <div ref={adminRef} className="route-view"><AdminApp /></div>}
  </SessionProvider>
}
