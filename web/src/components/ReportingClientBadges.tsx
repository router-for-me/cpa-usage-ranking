// 排行榜上报客户端纯图标标记。
// 图标来源与许可（详见 THIRD_PARTY_NOTICES.md）：
// - EasyCLIProxyAPI（../assets/ecpa-mark.webp）：源自 router-for-me/EasyCLIProxyAPI（MIT License, Copyright (c) 2026 Router-For.ME）
// - Oh-My-CPA 内联 SVG：源自 WizisCool/oh-my-cpa 的 web/public/favicon.svg（MIT License, Copyright (c) 2026 JUNZE）
import { useCallback, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import ecpaMarkUrl from '../assets/ecpa-mark.webp'
import { useI18n } from '../i18n'
import { resolveReportingClients, type ReportingClientId, type ReportingClientMeta } from '../reportingClients'

const TOOLTIP_GAP = 8
const TOOLTIP_VIEWPORT_PADDING = 8
const TOOLTIP_SETTLE_MS = 260

type ActiveTooltip = {
  clientId: ReportingClientId
  name: string
  anchor: HTMLElement
  resolvedKey: string
}

function ReportingClientIcon({ id }: { id: ReportingClientId }) {
  if (id === 'keeper') {
    return (
      <svg
        className="client-mark-svg"
        viewBox="13.5 -3.2 168 168"
        width={13}
        height={13}
        aria-hidden="true"
        focusable="false"
      >
        <g transform="translate(12 20)">
          <rect x="12" y="52" width="52" height="60" rx="10" fill="#2563eb" fillOpacity=".9" transform="rotate(-38 38 82)" />
          <rect x="29" y="27" width="48" height="64" rx="10" fill="#06b6d4" fillOpacity=".82" transform="rotate(-13 53 59)" />
          <rect x="61" y="8" width="50" height="68" rx="10" fill="#10b981" fillOpacity=".78" transform="rotate(24 86 42)" />
          <rect x="96" y="26" width="48" height="64" rx="10" fill="#fbbf24" fillOpacity=".82" transform="rotate(41 120 58)" />
          <rect x="116" y="51" width="47" height="61" rx="10" fill="#fb5a5a" fillOpacity=".82" transform="rotate(15 139.5 81.5)" />
          <rect x="94" y="70" width="58" height="40" rx="10" fill="#db2777" fillOpacity=".82" transform="rotate(2 123 90)" />
        </g>
      </svg>
    )
  }

  if (id === 'easy-cliproxyapi') {
    return (
      <img
        className="client-mark-raster"
        src={ecpaMarkUrl}
        width={12}
        height={12}
        alt=""
        aria-hidden="true"
        draggable={false}
      />
    )
  }

  return (
    <svg
      className="client-mark-svg"
      viewBox="2 2 60 60"
      width={13}
      height={13}
      aria-hidden="true"
      focusable="false"
    >
      <path
        className="client-mark-omc-ink"
        d="M 13 2 H 51 A 11 11 0 0 1 62 13 V 30 H 47 V 19 A 2 2 0 0 0 45 17 H 19 A 2 2 0 0 0 17 19 V 45 A 2 2 0 0 0 19 47 H 26 V 62 H 13 A 11 11 0 0 1 2 51 V 13 A 11 11 0 0 1 13 2 Z"
      />
      <path
        className="client-mark-omc-accent"
        d="M 47 36 H 62 V 51 A 11 11 0 0 1 51 62 H 32 V 47 H 45 A 2 2 0 0 0 47 45 Z"
      />
    </svg>
  )
}

export interface ReportingClientBadgesProps {
  clients?: readonly unknown[] | null
  resolvedClients?: readonly ReportingClientMeta[]
  className?: string
  decorative?: boolean
}

export function ReportingClientBadges({
  clients,
  resolvedClients,
  className,
  decorative = false,
}: ReportingClientBadgesProps) {
  const { m } = useI18n()
  const tooltipId = useId()
  const tooltipRef = useRef<HTMLDivElement | null>(null)
  const lastPointerTypeRef = useRef('')
  const [activeTooltip, setActiveTooltip] = useState<ActiveTooltip | null>(null)
  const resolved = resolvedClients ?? resolveReportingClients(clients)
  const resolvedKey = resolved.map((client) => client.id).join(',')
  if (activeTooltip && activeTooltip.resolvedKey !== resolvedKey) {
    setActiveTooltip(null)
  }
  const visibleTooltip = activeTooltip && activeTooltip.resolvedKey === resolvedKey ? activeTooltip : null

  const openTooltip = useCallback((client: ReportingClientMeta, anchor: HTMLElement) => {
    setActiveTooltip((current) => (
      current?.anchor === anchor && current.clientId === client.id && current.resolvedKey === resolvedKey
        ? current
        : { clientId: client.id, name: client.name, anchor, resolvedKey }
    ))
  }, [resolvedKey])

  const closeTooltip = useCallback((anchor?: HTMLElement) => {
    setActiveTooltip((current) => {
      if (!current) return null
      if (anchor && current.anchor !== anchor) return current
      return null
    })
  }, [])

  // 浮层挂到 document.body，绕开领奖台卡片、列表行与磁贴卡的 contain: paint 裁剪，并在悬停上浮过渡期间对齐锚点。
  useLayoutEffect(() => {
    if (!visibleTooltip) return

    const positionTooltip = () => {
      const tipEl = tooltipRef.current
      if (!tipEl || !visibleTooltip.anchor.isConnected) return false
      const anchorRect = visibleTooltip.anchor.getBoundingClientRect()
      const tipRect = tipEl.getBoundingClientRect()
      const viewportWidth = window.innerWidth
      const viewportHeight = window.innerHeight
      const tipWidth = tipRect.width > 0 ? tipRect.width : 96
      const tipHeight = tipRect.height > 0 ? tipRect.height : 26
      const minX = TOOLTIP_VIEWPORT_PADDING + tipWidth / 2
      const maxX = viewportWidth - TOOLTIP_VIEWPORT_PADDING - tipWidth / 2
      const anchorCenterX = anchorRect.left + anchorRect.width / 2
      const x = maxX >= minX ? Math.max(minX, Math.min(anchorCenterX, maxX)) : viewportWidth / 2
      const spaceAbove = anchorRect.top - TOOLTIP_GAP - TOOLTIP_VIEWPORT_PADDING
      const spaceBelow = viewportHeight - anchorRect.bottom - TOOLTIP_GAP - TOOLTIP_VIEWPORT_PADDING
      const placeAbove = spaceAbove >= tipHeight || spaceAbove >= spaceBelow
      const y = placeAbove ? anchorRect.top - TOOLTIP_GAP : anchorRect.bottom + TOOLTIP_GAP

      tipEl.style.left = `${Math.round(x)}px`
      tipEl.style.top = `${Math.round(y)}px`
      tipEl.style.transform = placeAbove ? 'translate(-50%, -100%)' : 'translateX(-50%)'
      tipEl.dataset.placement = placeAbove ? 'above' : 'below'
      return true
    }

    const positioned = positionTooltip()

    let rafId = 0
    const settleUntil = performance.now() + TOOLTIP_SETTLE_MS
    const trackHoverLift = (now: number) => {
      if (!visibleTooltip.anchor.isConnected) {
        setActiveTooltip(null)
        return
      }
      positionTooltip()
      if (now < settleUntil) {
        rafId = window.requestAnimationFrame(trackHoverLift)
      }
    }
    rafId = positioned
      ? window.requestAnimationFrame(trackHoverLift)
      : window.requestAnimationFrame(() => setActiveTooltip(null))

    const dismiss = () => setActiveTooltip(null)
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') dismiss()
    }
    window.addEventListener('scroll', dismiss, true)
    window.addEventListener('resize', dismiss)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('pointerdown', dismiss, true)

    return () => {
      window.cancelAnimationFrame(rafId)
      window.removeEventListener('scroll', dismiss, true)
      window.removeEventListener('resize', dismiss)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('pointerdown', dismiss, true)
    }
  }, [visibleTooltip])

  if (resolved.length === 0) return null

  return (
    <>
      <span
        role={decorative ? undefined : 'list'}
        aria-label={decorative ? undefined : m.panel.reportingClients}
        data-reporting-clients=""
        className={className ? `client-badges ${className}` : 'client-badges'}
      >
        {resolved.map((client) => {
          const isOpen = visibleTooltip?.clientId === client.id
          return (
            <span
              key={client.id}
              role={decorative ? undefined : 'listitem'}
              className="client-mark-item"
            >
              <span
                role={decorative ? undefined : 'img'}
                aria-label={decorative ? undefined : client.name}
                aria-describedby={!decorative && isOpen ? tooltipId : undefined}
                data-reporting-client={client.id}
                className="client-mark"
                onPointerEnter={(event) => {
                  lastPointerTypeRef.current = event.pointerType
                  if (event.pointerType === 'touch') return
                  openTooltip(client, event.currentTarget)
                }}
                onMouseEnter={(event) => {
                  if (lastPointerTypeRef.current === 'touch') return
                  openTooltip(client, event.currentTarget)
                }}
                onPointerLeave={(event) => {
                  if (event.pointerType === 'touch') return
                  closeTooltip(event.currentTarget)
                }}
                onMouseLeave={(event) => {
                  closeTooltip(event.currentTarget)
                }}
                onPointerDown={(event) => {
                  lastPointerTypeRef.current = event.pointerType
                  closeTooltip(event.currentTarget)
                }}
              >
                <ReportingClientIcon id={client.id} />
              </span>
            </span>
          )
        })}
      </span>
      {visibleTooltip && typeof document !== 'undefined' && createPortal(
        <div
          id={tooltipId}
          ref={tooltipRef}
          role="tooltip"
          className="client-mark-tooltip"
        >
          {visibleTooltip.name}
        </div>,
        document.body,
      )}
    </>
  )
}
