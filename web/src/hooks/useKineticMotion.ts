import { useCallback, useEffect, useRef, useState, type CSSProperties, type PointerEvent, type RefObject } from 'react'

// 零重渲染聚光灯指针追踪：直接写入元素级 CSS 变量，不在指针移动时触发 React 状态更新。
export function updateSpotlightCoords(event: PointerEvent<HTMLElement>) {
  const rect = event.currentTarget.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return
  const x = Math.round(event.clientX - rect.left)
  const y = Math.round(event.clientY - rect.top)
  event.currentTarget.style.setProperty('--spot-x', `${x}px`)
  event.currentTarget.style.setProperty('--spot-y', `${y}px`)
}

export type SlidingThumbGeometry = {
  x: number
  y: number
  width: number
  height: number
  ready: boolean
  animate: boolean
}

// 测量容器内当前激活项（[aria-pressed="true"] 或 [aria-current="page"]）的真实几何位置：
// - 切换激活项时启用弹簧过渡（animate: true）；
// - 首次挂载与视口缩放重排时瞬时对齐（transition: 'none'），杜绝跨断点缩放残影与溢出。
export function useSlidingIndicator(ref: RefObject<HTMLElement | null>, activeKey: string): CSSProperties {
  const [thumb, setThumb] = useState<SlidingThumbGeometry>({
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    ready: false,
    animate: false,
  })
  const prevKeyRef = useRef<string | null>(null)

  const measure = useCallback(
    (animate: boolean) => {
      const container = ref.current
      if (!container) return
      const target = container.querySelector<HTMLElement>('[aria-pressed="true"], [aria-current="page"]')
      if (!target || target.offsetWidth <= 0 || target.offsetHeight <= 0) {
        delete container.dataset.gliderReady
        setThumb((prev) => (prev.ready ? { ...prev, ready: false, animate: false } : prev))
        return
      }
      container.dataset.gliderReady = 'true'
      const next: SlidingThumbGeometry = {
        x: target.offsetLeft,
        y: target.offsetTop,
        width: target.offsetWidth,
        height: target.offsetHeight,
        ready: true,
        animate,
      }
      setThumb((prev) =>
        prev.ready === next.ready
        && prev.animate === next.animate
        && prev.x === next.x
        && prev.y === next.y
        && prev.width === next.width
        && prev.height === next.height
          ? prev
          : next,
      )
    },
    [ref],
  )

  useEffect(() => {
    const shouldAnimate = prevKeyRef.current !== null && prevKeyRef.current !== activeKey
    prevKeyRef.current = activeKey
    const frame = window.requestAnimationFrame(() => measure(shouldAnimate))
    return () => window.cancelAnimationFrame(frame)
  }, [activeKey, measure])

  useEffect(() => {
    const container = ref.current
    if (!container) return
    const snap = () => measure(false)
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(snap) : null
    if (observer) {
      observer.observe(container)
      for (const child of Array.from(container.children)) {
        if (child instanceof HTMLElement) observer.observe(child)
      }
    }
    window.addEventListener('resize', snap, { passive: true })
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', snap)
    }
  }, [activeKey, measure, ref])

  if (!thumb.ready) return { opacity: 0, transition: 'none' }
  return {
    transform: `translate3d(${thumb.x}px, ${thumb.y}px, 0)`,
    width: `${thumb.width}px`,
    height: `${thumb.height}px`,
    opacity: 1,
    ...(thumb.animate ? {} : { transition: 'none' }),
  }
}
