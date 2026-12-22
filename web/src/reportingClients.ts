export type ReportingClientId = 'keeper' | 'easy-cliproxyapi' | 'oh-my-cpa'

export interface ReportingClientMeta {
  readonly id: ReportingClientId
  readonly name: string
}

const CLIENT_CATALOG: Readonly<Record<ReportingClientId, ReportingClientMeta>> = {
  keeper: { id: 'keeper', name: 'Keeper' },
  'easy-cliproxyapi': { id: 'easy-cliproxyapi', name: 'EasyCLIProxyAPI' },
  'oh-my-cpa': { id: 'oh-my-cpa', name: 'Oh-My-CPA' },
}

const CLIENT_ALIAS_MAP = new Map<string, ReportingClientId>([
  ['keeper', 'keeper'],
  ['cpa-usage-keeper', 'keeper'],
  ['easy-cliproxyapi', 'easy-cliproxyapi'],
  ['ecpa', 'easy-cliproxyapi'],
  ['oh-my-cpa', 'oh-my-cpa'],
])

// 按服务端数组顺序解析白名单客户端并按实体去重，未知值与非法元素静默忽略。
export function resolveReportingClients(clients?: readonly unknown[] | null): ReportingClientMeta[] {
  if (!Array.isArray(clients) || clients.length === 0) return []
  const seen = new Set<ReportingClientId>()
  const resolved: ReportingClientMeta[] = []
  for (const raw of clients) {
    if (typeof raw !== 'string') continue
    const canonicalId = CLIENT_ALIAS_MAP.get(raw.trim().toLowerCase())
    if (!canonicalId || seen.has(canonicalId)) continue
    seen.add(canonicalId)
    resolved.push(CLIENT_CATALOG[canonicalId])
  }
  return resolved
}
