import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type HTMLAttributes,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from 'react'
import { formatMetric, type MetricKind } from '../formatMetrics'
import { useDecorativeMotion } from '../hooks/useDecorativeMotion'
import { updateSpotlightCoords } from '../hooks/useKineticMotion'
import type { Locale } from '../i18n'

type SpotlightCardProps = HTMLAttributes<HTMLDivElement> & {
  children: ReactNode
  onActivate?: () => void
}

export function SpotlightCard({ className = '', onPointerMove, onActivate, onClick, onKeyDown, children, ...rest }: SpotlightCardProps) {
  const handlePointerMove = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      updateSpotlightCoords(event)
      onPointerMove?.(event)
    },
    [onPointerMove],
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
      onPointerMove={handlePointerMove}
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

// 领奖台数值平滑过渡：仅在切换榜单/周期的 340ms 内插值紧凑数值，落点严格使用 BigInt 安全的 formatMetric 结果。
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
  const [anim, setAnim] = useState<{ target: string; text: string } | null>(null)
  const previousRef = useRef<{ prefix: string; num: number; suffix: string } | null>(null)

  useEffect(() => {
    const match = finalFormatted.match(formattedPartsPattern)
    if (!match) {
      previousRef.current = null
      return
    }
    const [, prefix, numRaw, suffix] = match
    const useGrouping = numRaw.includes(',')
    const numStr = numRaw.replace(/,/g, '')
    const targetNum = Number.parseFloat(numStr)
    const decimals = numStr.includes('.') ? numStr.split('.')[1].length : 0
    const prev = previousRef.current
    previousRef.current = { prefix, num: targetNum, suffix }

    if (
      !allowMotion
      || !prev
      || !Number.isFinite(targetNum)
      || Math.abs(targetNum) > 1e15
      || (prev.prefix === prefix && prev.suffix === suffix && Math.abs(prev.num - targetNum) < 0.005)
    ) {
      return
    }

    const startNum = prev.prefix === prefix && prev.suffix === suffix ? prev.num : targetNum * 0.76
    const duration = 340
    const startedAt = performance.now()
    let frameId = 0

    const tick = (now: number) => {
      const elapsed = Math.min(1, (now - startedAt) / duration)
      if (elapsed >= 1) {
        setAnim({ target: finalFormatted, text: finalFormatted })
        return
      }
      const eased = 1 - (1 - elapsed) ** 3
      const current = startNum + (targetNum - startNum) * eased
      const formattedNum = useGrouping
        ? current.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals })
        : current.toFixed(decimals)
      setAnim({ target: finalFormatted, text: `${prefix}${formattedNum}${suffix}` })
      frameId = window.requestAnimationFrame(tick)
    }

    frameId = window.requestAnimationFrame(tick)
    return () => window.cancelAnimationFrame(frameId)
  }, [allowMotion, finalFormatted])

  const text = allowMotion && anim && anim.target === finalFormatted ? anim.text : finalFormatted
  return <span ref={spanRef} className={className}>{text}</span>
}
