import { lazy, Suspense, useEffect, useState } from 'react'
import App from './App'
import AdminApp from './admin/AdminApp'
import { SessionProvider } from './admin/SessionProvider'
import { usePathname } from './navigation'

const InsightsApp = lazy(() => import('./insights/InsightsApp'))

export default function RootApp() {
  const pathname = usePathname()
  const admin = pathname.startsWith('/admin/')
  const insights = pathname === '/insights'
  // 首次访问 /insights 时才挂载懒加载包，确保排行榜首屏不加载 Insights/Chart.js 代码；之后切走用 hidden 保留状态。
  const [insightsMounted, setInsightsMounted] = useState(insights)
  if (insights && !insightsMounted) {
    setInsightsMounted(true)
  }
  useEffect(() => {
    if (window.location.pathname !== pathname) {
      window.history.replaceState({}, '', `${pathname}${window.location.search}${window.location.hash}`)
    }
  }, [pathname])
  return <SessionProvider>
    <div className="route-view" hidden={admin || insights}><App active={!admin && !insights} /></div>
    {insightsMounted && (
      <div className="route-view" hidden={!insights}>
        <Suspense fallback={null}>
          <InsightsApp active={insights} />
        </Suspense>
      </div>
    )}
    {admin && <div className="route-view"><AdminApp /></div>}
  </SessionProvider>
}
