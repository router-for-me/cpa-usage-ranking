import { useEffect, useState } from 'react'
import App from './App'
import AdminApp from './admin/AdminApp'
import { SessionProvider } from './admin/SessionProvider'
import InsightsApp from './insights/InsightsApp'
import { usePathname } from './navigation'

export default function RootApp() {
  const pathname = usePathname()
  const admin = pathname.startsWith('/admin/')
  const insights = pathname === '/insights'
  // 洞察页代码随主包一起加载，切换时没有额外下载；首次访问 /insights 时才挂载（此前不请求洞察数据），之后切走用 hidden 保留状态。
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
        <InsightsApp active={insights} />
      </div>
    )}
    {admin && <div className="route-view"><AdminApp /></div>}
  </SessionProvider>
}
