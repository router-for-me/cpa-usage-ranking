import {
  useCallback,
  useLayoutEffect,
  useRef,
  type HTMLAttributes,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from 'react'
import { formatMetric, type MetricKind } from '../formatMetrics'
import { useDecorativeMotion } from '../hooks/useDecorativeMotion'
import { clearSpotlight, primeSpotlight, updateSpotlightCoords } from '../hooks/useKineticMotion'
import type { Locale } from '../i18n'

type SpotlightCardProps = HTMLAttributes<HTMLDivElement> & {
  children: ReactNode
  onActivate?: () => void
}

export function SpotlightCard({
  className = '',
  onPointerEnter,
  onPointerMove,
  onPointerLeave,
  onActivate,
  onClick,
  onKeyDown,
  children,
  ...rest
}: SpotlightCardProps) {
  const handlePointerEnter = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      primeSpotlight(event)
      onPointerEnter?.(event)
    },
    [onPointerEnter],
  )
  const handlePointerMove = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      updateSpotlightCoords(event)
      onPointerMove?.(event)
    },
    [onPointerMove],
  )
  const handlePointerLeave = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      clearSpotlight(event)
      onPointerLeave?.(event)
    },
    [onPointerLeave],
  )
  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (onActivate && (event.key === 'Enter' || event.key === ' ')) {
        event.preventDefault()
        onActivate()
      }
      onKeyDown?.(event)
    },
    [onActivate, onKeyDown],
  )
  return (
    <div
      className={`spotlight-card${className ? ` ${className}` : ''}`}
      onPointerEnter={handlePointerEnter}
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
      onClick={onActivate ? (event) => { onActivate(); onClick?.(event) } : onClick}
      onKeyDown={onActivate ? handleKeyDown : onKeyDown}
      role={onActivate ? 'button' : rest.role}
      tabIndex={onActivate ? 0 : rest.tabIndex}
      {...rest}
    >
      {children}
    </div>
  )
}

const formattedPartsPattern = /^([<>$]?)(\d[\d,]*(?:\.\d+)?)(.*)$/
const numberFormatCache = new Map<number, Intl.NumberFormat>()

function formatInterpolatedValue(value: number, useGrouping: boolean, decimals: number): string {
  if (!useGrouping) return value.toFixed(decimals)
  let formatter = numberFormatCache.get(decimals)
  if (!formatter) {
    formatter = new Intl.NumberFormat('en-US', {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    })
    numberFormatCache.set(decimals, formatter)
  }
  return formatter.format(value)
}

// 领奖台数值零重渲染过渡：在 220ms 内直接更新 DOM textContent，不触发任何 React 状态重渲染，落点严格写入 BigInt 安全的 formatMetric 结果。
export function AnimatedMetric({
  value,
  kind,
  locale,
  className = '',
}: {
  value: string
  kind: MetricKind
  locale: Locale
  className?: string
}) {
  const spanRef = useRef<HTMLSpanElement | null>(null)
  const allowMotion = useDecorativeMotion(spanRef)
  const finalFormatted = formatMetric(value, kind, locale)
  const displayedRef = useRef<{ prefix: string; num: number; suffix: string } | null>(null)

  useLayoutEffect(() => {
    const node = spanRef.current
    const match = finalFormatted.match(formattedPartsPattern)
    if (!match) {
      displayedRef.current = null
      if (node) node.textContent = finalFormatted
      return
    }
    const [, prefix, numRaw, suffix] = match
    const useGrouping = numRaw.includes(',')
    const numStr = numRaw.replace(/,/g, '')
    const targetNum = Number.parseFloat(numStr)
    const decimals = numStr.includes('.') ? numStr.split('.')[1].length : 0
    const prev = displayedRef.current

    if (
      !node
      || !allowMotion
      || !prev
      || !Number.isFinite(targetNum)
      || Math.abs(targetNum) > 1e15
      || (prev.prefix === prefix && prev.suffix === suffix && Math.abs(prev.num - targetNum) < 0.005)
    ) {
      displayedRef.current = { prefix, num: targetNum, suffix }
      if (node) node.textContent = finalFormatted
      return
    }

    const startNum = prev.prefix === prefix && prev.suffix === suffix ? prev.num : targetNum * 0.76
    const duration = 220
    const startedAt = performance.now()
    let frameId = 0

    // 在绘制前立即从当前实际显示值无缝衔接插值，连续快速切榜也不会跳变。
    let lastRendered = `${prefix}${formatInterpolatedValue(startNum, useGrouping, decimals)}${suffix}`
    displayedRef.current = { prefix, num: startNum, suffix }
    node.textContent = lastRendered

    const tick = (now: number) => {
      const elapsed = Math.max(0, Math.min(1, (now - startedAt) / duration))
      if (elapsed >= 1) {
        displayedRef.current = { prefix, num: targetNum, suffix }
        if (lastRendered !== finalFormatted) node.textContent = finalFormatted
        return
      }
      const eased = 1 - (1 - elapsed) ** 3
      const current = startNum + (targetNum - startNum) * eased
      displayedRef.current = { prefix, num: current, suffix }
      const nextText = `${prefix}${formatInterpolatedValue(current, useGrouping, decimals)}${suffix}`
      if (nextText !== lastRendered) {
        lastRendered = nextText
        node.textContent = nextText
      }
      frameId = window.requestAnimationFrame(tick)
    }

    frameId = window.requestAnimationFrame(tick)
    return () => {
      window.cancelAnimationFrame(frameId)
    }
  }, [allowMotion, finalFormatted])

  return <span ref={spanRef} className={className}>{finalFormatted}</span>
}
