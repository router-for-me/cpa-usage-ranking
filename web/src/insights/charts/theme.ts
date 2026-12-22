import { useMemo, useSyncExternalStore } from 'react'
import { formatCount, formatCurrency } from '../../formatMetrics'
import { getResolvedTheme, useTheme, type ResolvedTheme } from '../../theme'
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
  tooltipSolidBg: string
  tooltipText: string
  tooltipMuted: string
  tooltipBorder: string
  fontFamily: string
}

const LIGHT_DEFAULT_THEME: ChartThemeTokens = {
  ink: '#111113',
  muted: '#52525b',
  subtle: '#71717a',
  line: '#e4e4e7',
  lineSubtle: '#efefef',
  surfaceRaised: '#ffffff',
  tooltipBg: 'rgba(24, 24, 27, 0.94)',
  tooltipSolidBg: '#18181b',
  tooltipText: '#f4f4f5',
  tooltipMuted: '#d4d4d8',
  tooltipBorder: 'rgba(255, 255, 255, 0.14)',
  fontFamily: 'Inter, "Noto Sans CJK SC", "Microsoft YaHei", system-ui, sans-serif',
}

const DARK_DEFAULT_THEME: ChartThemeTokens = {
  ink: '#f4f4f5',
  muted: '#a1a1aa',
  subtle: '#8b8b94',
  line: '#242428',
  lineSubtle: '#1c1c20',
  surfaceRaised: '#111113',
  tooltipBg: 'rgba(24, 24, 27, 0.96)',
  tooltipSolidBg: '#18181b',
  tooltipText: '#f4f4f5',
  tooltipMuted: '#d4d4d8',
  tooltipBorder: 'rgba(255, 255, 255, 0.14)',
  fontFamily: 'Inter, "Noto Sans CJK SC", "Microsoft YaHei", system-ui, sans-serif',
}

function readCssToken(style: CSSStyleDeclaration, name: string, fallback: string): string {
  const value = style.getPropertyValue(name).trim()
  return value || fallback
}

export function readChartTheme(resolved: ResolvedTheme = getResolvedTheme()): ChartThemeTokens {
  const fallback = resolved === 'dark' ? DARK_DEFAULT_THEME : LIGHT_DEFAULT_THEME
  if (typeof window === 'undefined' || typeof document === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return fallback
  }
  const style = window.getComputedStyle(document.documentElement)
  const fontFamily = style.fontFamily?.trim() || fallback.fontFamily
  return {
    ink: readCssToken(style, '--ink', fallback.ink),
    muted: readCssToken(style, '--muted', fallback.muted),
    subtle: readCssToken(style, '--subtle', fallback.subtle),
    line: readCssToken(style, '--line', fallback.line),
    lineSubtle: readCssToken(style, '--line-subtle', fallback.lineSubtle),
    surfaceRaised: readCssToken(style, '--surface-raised', fallback.surfaceRaised),
    tooltipBg: readCssToken(style, '--chart-tooltip-bg', fallback.tooltipBg),
    tooltipSolidBg: readCssToken(style, '--chart-tooltip-solid-bg', fallback.tooltipSolidBg),
    tooltipText: readCssToken(style, '--chart-tooltip-ink', fallback.tooltipText),
    tooltipMuted: readCssToken(style, '--chart-tooltip-muted', fallback.tooltipMuted),
    tooltipBorder: readCssToken(style, '--chart-tooltip-border', fallback.tooltipBorder),
    fontFamily,
  }
}

export function useChartTheme(): { theme: ChartThemeTokens; resolvedTheme: ResolvedTheme } {
  const { resolved } = useTheme()
  const theme = useMemo(() => readChartTheme(resolved), [resolved])
  return { theme, resolvedTheme: resolved }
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

// 进行中桶折成两行，避免窄画布下 Chart.js 单行标题超出画布右侧被裁切。
export function formatBucketTooltipTitle(
  start: string,
  granularity: InsightsGranularity,
  isPartial: boolean,
  inProgressLabel: string,
): string | string[] {
  const base = formatBucketTitle(start, granularity)
  return isPartial && inProgressLabel ? [base, inProgressLabel] : base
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
): string {
  let decimals = 1
  if (scaledStep !== undefined && Number.isFinite(scaledStep) && scaledStep > 0) {
    if (scaledStep < 0.1) {
      decimals = Math.min(3, Math.ceil(-Math.log10(scaledStep) - 1e-9))
    } else if (scaledStep < 1 && Math.abs(scaledStep * 10 - Math.round(scaledStep * 10)) > 1e-4) {
      decimals = 2
    }
  }
  return `${Number(scaled.toFixed(decimals))}${suffix}`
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
    // 线性轴按步长保留相同精度；对数轴没有固定步长，省略无意义的尾零。
    const hasStep = tickStep !== undefined && Number.isFinite(tickStep) && tickStep > 0
    const decimals = hasStep ? costDecimalsForStep(tickStep) : costDecimalsForStep(Math.abs(value))
    return `$${value.toLocaleString('en-US', {
      minimumFractionDigits: hasStep ? decimals : 0,
      maximumFractionDigits: decimals,
    })}`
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
