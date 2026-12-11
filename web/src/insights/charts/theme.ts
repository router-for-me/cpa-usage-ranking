import { useSyncExternalStore } from 'react'
import { formatCount, formatCurrency } from '../../formatMetrics'
import type { InsightsGranularity, InsightsRankBy } from '../api'

export const CHART_ANIMATION_MS = 420

export interface ChartThemeTokens {
  ink: string
  muted: string
  subtle: string
  line: string
  lineSubtle: string
  surfaceRaised: string
  tooltipBg: string
  tooltipText: string
  tooltipMuted: string
  tooltipBorder: string
  fontFamily: string
}

const DEFAULT_THEME: ChartThemeTokens = {
  ink: '#0f172a',
  muted: '#475569',
  subtle: '#64748b',
  line: '#e2e8f0',
  lineSubtle: '#edf1f7',
  surfaceRaised: '#ffffff',
  tooltipBg: 'rgba(15, 23, 42, 0.94)',
  tooltipText: '#f8fafc',
  tooltipMuted: '#cbd5e1',
  tooltipBorder: 'rgba(148, 163, 184, 0.25)',
  fontFamily: 'Inter, "Noto Sans CJK SC", "Microsoft YaHei", system-ui, sans-serif',
}

function readCssToken(style: CSSStyleDeclaration, name: string, fallback: string): string {
  const value = style.getPropertyValue(name).trim()
  return value || fallback
}

export function readChartTheme(): ChartThemeTokens {
  if (typeof window === 'undefined' || typeof document === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return DEFAULT_THEME
  }
  const style = window.getComputedStyle(document.documentElement)
  const fontFamily = style.fontFamily?.trim() || DEFAULT_THEME.fontFamily
  return {
    ink: readCssToken(style, '--ink', DEFAULT_THEME.ink),
    muted: readCssToken(style, '--muted', DEFAULT_THEME.muted),
    subtle: readCssToken(style, '--subtle', DEFAULT_THEME.subtle),
    line: readCssToken(style, '--line', DEFAULT_THEME.line),
    lineSubtle: readCssToken(style, '--line-subtle', DEFAULT_THEME.lineSubtle),
    surfaceRaised: readCssToken(style, '--surface-raised', DEFAULT_THEME.surfaceRaised),
    tooltipBg: DEFAULT_THEME.tooltipBg,
    tooltipText: DEFAULT_THEME.tooltipText,
    tooltipMuted: DEFAULT_THEME.tooltipMuted,
    tooltipBorder: DEFAULT_THEME.tooltipBorder,
    fontFamily,
  }
}

function subscribeReducedMotion(callback: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return () => {}
  }
  const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
  mq.addEventListener('change', callback)
  return () => mq.removeEventListener('change', callback)
}

function getReducedMotionSnapshot(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

export function useReducedMotion(): boolean {
  return useSyncExternalStore(subscribeReducedMotion, getReducedMotionSnapshot, () => false)
}

export function formatShortBucketLabel(start: string, granularity: InsightsGranularity): string {
  // start 为 UTC YYYY-MM-DD
  if (start.length >= 10) {
    return granularity === 'week' ? start.slice(5, 10) : start.slice(5, 10)
  }
  return start
}

function addUtcDays(dateStr: string, days: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr)
  if (!match) return dateStr
  const dt = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + days))
  const y = dt.getUTCFullYear()
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0')
  const d = String(dt.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

export function formatBucketTitle(start: string, granularity: InsightsGranularity): string {
  if (granularity === 'week') {
    return `${start} – ${addUtcDays(start, 6)} UTC`
  }
  return `${start} UTC`
}

export function formatAxisNumber(value: number, rankBy: InsightsRankBy, percentMode: boolean): string {
  if (!Number.isFinite(value)) return ''
  if (percentMode) {
    if (value >= 10 || value === 0) return `${Math.round(value)}%`
    if (value >= 1) return `${Number(value.toFixed(1))}%`
    return `${Number(value.toFixed(2))}%`
  }
  if (rankBy === 'cost') {
    if (value === 0) return '$0'
    if (value < 1) return `$${Number(value.toFixed(2))}`
    if (value >= 1_000_000) return `$${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
    if (value >= 1_000) return `$${(value / 1_000).toFixed(1).replace(/\.0$/, '')}K`
    return `$${Math.round(value)}`
  }
  if (value === 0) return '0'
  if (value > 0 && value < 1) return String(Number(value.toFixed(2)))
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(1).replace(/\.0$/, '')}B`
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/, '')}K`
  return String(Math.round(value))
}

export function formatMetricValue(raw: string | null, rankBy: InsightsRankBy): string {
  if (raw === null) return '—'
  if (rankBy === 'cost') return formatCurrency(raw)
  return formatCount(raw)
}

export function computeLogAxisMin(values: readonly (number | null)[]): number | undefined {
  let minPositive = Number.POSITIVE_INFINITY
  for (const val of values) {
    if (val !== null && Number.isFinite(val) && val > 0 && val < minPositive) {
      minPositive = val
    }
  }
  if (!Number.isFinite(minPositive)) return undefined
  const exp = Math.floor(Math.log10(minPositive))
  const lowerPower = 10 ** exp
  // 保证坐标轴下限严格低于最小正值，避免堆叠柱最底层贴齐下限时高度归零。
  return Math.abs(minPositive - lowerPower) / lowerPower < 1e-6 ? 10 ** (exp - 1) : lowerPower
}
