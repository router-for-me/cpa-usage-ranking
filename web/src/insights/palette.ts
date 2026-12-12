// 10 色模型排名调色板（按当前排名依次分配，避免按名称哈希导致前 10 撞色）。
export const MODEL_PALETTE: readonly string[] = [
  '#7c3aed', // Violet
  '#f05228', // Coral
  '#06b6d4', // Teal
  '#10b981', // Emerald
  '#3b82f6', // Sapphire
  '#f59e0b', // Amber
  '#ec4899', // Rose
  '#6366f1', // Indigo
  '#14b8a6', // Jade
  '#ea580c', // Burnt Orange
] as const

export const OTHER_MODEL_COLOR = '#94a3b8'

export function modelColorForRank(rankIndex: number): string {
  const safeIndex = ((Math.trunc(rankIndex) % MODEL_PALETTE.length) + MODEL_PALETTE.length) % MODEL_PALETTE.length
  return MODEL_PALETTE[safeIndex]
}

export function buildModelColorMap(rankedModels: readonly string[]): Map<string, string> {
  const map = new Map<string, string>()
  rankedModels.forEach((model, index) => {
    map.set(model, modelColorForRank(index))
  })
  return map
}

export function withAlpha(hex: string, alpha: number): string {
  const clean = hex.trim().replace(/^#/, '')
  const clamped = Math.max(0, Math.min(1, alpha))
  if (/^[0-9a-fA-F]{6}$/.test(clean)) {
    const r = Number.parseInt(clean.slice(0, 2), 16)
    const g = Number.parseInt(clean.slice(2, 4), 16)
    const b = Number.parseInt(clean.slice(4, 6), 16)
    return `rgba(${r}, ${g}, ${b}, ${clamped})`
  }
  if (/^[0-9a-fA-F]{3}$/.test(clean)) {
    const r = Number.parseInt(clean[0] + clean[0], 16)
    const g = Number.parseInt(clean[1] + clean[1], 16)
    const b = Number.parseInt(clean[2] + clean[2], 16)
    return `rgba(${r}, ${g}, ${b}, ${clamped})`
  }
  return hex
}
