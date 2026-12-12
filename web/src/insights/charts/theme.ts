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

export function computeTickStep(ticks: readonly { value: number }[]): number | undefined {
  let minStep = Number.POSITIVE_INFINITY
  for (let i = 1; i < ticks.length; i++) {
    const diff = Math.abs(ticks[i].value - ticks[i - 1].value)
    if (Number.isFinite(diff) && diff > 1e-12 && diff < minStep) {
      minStep = diff
    }
  }
  return Number.isFinite(minStep) ? minStep : undefined
}

function costDecimalsForStep(step: number): number {
  if (step >= 1 && Math.abs(step - Math.round(step)) < 1e-6) return 0
  if (step >= 0.01) return 2
  return Math.min(4, Math.max(2, Math.ceil(-Math.log10(step) - 1e-9)))
}

function formatCompactAxis(
  scaled: number,
  scaledStep: number | undefined,
  suffix: string,
  prefix = '',
): string {
  let decimals = 1
  if (scaledStep !== undefined && Number.isFinite(scaledStep) && scaledStep > 0) {
    if (scaledStep < 0.1) {
      decimals = Math.min(3, Math.ceil(-Math.log10(scaledStep) - 1e-9))
    } else if (scaledStep < 1 && Math.abs(scaledStep * 10 - Math.round(scaledStep * 10)) > 1e-4) {
      decimals = 2
    }
  }
  return `${prefix}${Number(scaled.toFixed(decimals))}${suffix}`
}

export function formatAxisNumber(
  value: number,
  rankBy: InsightsRankBy,
  percentMode: boolean,
  tickStep?: number,
): string {
  if (!Number.isFinite(value)) return ''
  if (percentMode) {
    if (value >= 10 || value === 0) return `${Math.round(value)}%`
    if (value >= 1) return `${Number(value.toFixed(1))}%`
    if (value >= 0.01) return `${Number(value.toFixed(2))}%`
    if (value > 0) {
      // 百分比对数轴可能生成 < 0.01% 的正刻度，保留至多 2 位有效数字且避免显示为 0%。
      const decimals = Math.min(20, Math.floor(-Math.log10(value)) + 2)
      const text = value.toFixed(decimals).replace(/\.?0+$/, '')
      return `${text === '0' ? value.toPrecision(1) : text}%`
    }
    return `${Number(value.toFixed(2))}%`
  }
  if (rankBy === 'cost') {
    if (value === 0) return '$0'
    if (value >= 1_000_000) {
      return formatCompactAxis(
        value / 1_000_000,
        tickStep !== undefined ? tickStep / 1_000_000 : undefined,
        'M',
        '$',
      )
    }
    if (value >= 1_000) {
      return formatCompactAxis(
        value / 1_000,
        tickStep !== undefined ? tickStep / 1_000 : undefined,
        'K',
        '$',
      )
    }
    if (tickStep !== undefined && Number.isFinite(tickStep) && tickStep > 0) {
      const decimals = costDecimalsForStep(tickStep)
      return decimals === 0 ? `$${Math.round(value)}` : `$${value.toFixed(decimals)}`
    }
    if (value < 1) {
      if (value >= 0.01) return `$${Number(value.toFixed(2))}`
      const decimals = Math.min(4, Math.ceil(-Math.log10(value) - 1e-9))
      return `$${Number(value.toFixed(decimals))}`
    }
    if (Math.abs(value - Math.round(value)) < 1e-6) return `$${Math.round(value)}`
    return `$${value.toFixed(2)}`
  }
  if (value === 0) return '0'
  if (value > 0 && value < 1) return String(Number(value.toFixed(2)))
  if (value >= 1_000_000_000_000) {
    return formatCompactAxis(
      value / 1_000_000_000_000,
      tickStep !== undefined ? tickStep / 1_000_000_000_000 : undefined,
      'T',
    )
  }
  if (value >= 1_000_000_000) {
    return formatCompactAxis(
      value / 1_000_000_000,
      tickStep !== undefined ? tickStep / 1_000_000_000 : undefined,
      'B',
    )
  }
  if (value >= 1_000_000) {
    return formatCompactAxis(
      value / 1_000_000,
      tickStep !== undefined ? tickStep / 1_000_000 : undefined,
      'M',
    )
  }
  if (value >= 1_000) {
    return formatCompactAxis(
      value / 1_000,
      tickStep !== undefined ? tickStep / 1_000 : undefined,
      'K',
    )
  }
  return String(Math.round(value))
}

function decimalsForTickStep(step: number, maxDecimals = 3): number {
  for (let d = 0; d <= maxDecimals; d++) {
    const scaled = step * 10 ** d
    if (Math.abs(scaled - Math.round(scaled)) < 1e-4 && Math.round(scaled) > 0) {
      return d
    }
  }
  return Math.min(maxDecimals, Math.max(1, Math.ceil(-Math.log10(step) - 1e-9)))
}

export function formatRatioAxisPercent(value: number, tickStep?: number): string {
  if (!Number.isFinite(value)) return ''
  if (value === 0) return '0%'
  if (tickStep !== undefined && Number.isFinite(tickStep) && tickStep > 0) {
    const decimals = decimalsForTickStep(tickStep, 3)
    return `${Number(value.toFixed(decimals))}%`
  }
  const abs = Math.abs(value)
  if (abs >= 10) return `${Number(value.toFixed(1))}%`
  if (abs >= 0.01) return `${Number(value.toFixed(2))}%`
  return `${Number(value.toFixed(3))}%`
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
