import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent, type RefObject } from 'react'

type CachedRect = {
  rect: DOMRect
  measuredAt: number
  epoch: number
}

type PendingSpotlight = {
  frameId: number
  clientX: number
  clientY: number
  markActive: boolean
}

const RECT_CACHE_TTL_MS = 150
const rectCache = new WeakMap<HTMLElement, CachedRect>()
const pendingSpotlights = new WeakMap<HTMLElement, PendingSpotlight>()
let layoutEpoch = 0
let layoutListenersBound = false

// 监听滚动与窗口尺寸变化，使缓存的 DOMRect 失效，避免鼠标移动期间高频同步触发布局回流。
function ensureLayoutListeners() {
  if (layoutListenersBound || typeof window === 'undefined') return
  layoutListenersBound = true
  const invalidate = () => { layoutEpoch += 1 }
  window.addEventListener('scroll', invalidate, { passive: true, capture: true })
  window.addEventListener('resize', invalidate, { passive: true })
}

function getCachedRect(element: HTMLElement, now: number): DOMRect {
  const cached = rectCache.get(element)
  if (cached && cached.epoch === layoutEpoch && now - cached.measuredAt < RECT_CACHE_TTL_MS) {
    return cached.rect
  }
  const rect = element.getBoundingClientRect()
  rectCache.set(element, { rect, measuredAt: now, epoch: layoutEpoch })
  return rect
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}

function scheduleSpotlight(event: PointerEvent<HTMLElement>, markActive: boolean) {
  if ((event.pointerType && event.pointerType !== 'mouse') || prefersReducedMotion()) return
  ensureLayoutListeners()
  const element = event.currentTarget
  const existing = pendingSpotlights.get(element)
  if (existing) {
    existing.clientX = event.clientX
    existing.clientY = event.clientY
    existing.markActive = existing.markActive || markActive
    return
  }
  const pending: PendingSpotlight = {
    frameId: 0,
    clientX: event.clientX,
    clientY: event.clientY,
    markActive,
  }
  pending.frameId = window.requestAnimationFrame((now) => {
    pendingSpotlights.delete(element)
    if (!element.isConnected) return
    const rect = getCachedRect(element, now)
    if (rect.width <= 0 || rect.height <= 0) return
    const x = Math.round(pending.clientX - rect.left)
    const y = Math.round(pending.clientY - rect.top)
    element.style.setProperty('--spot-x', `${x}px`)
    element.style.setProperty('--spot-y', `${y}px`)
    if (pending.markActive) element.dataset.spotActive = 'true'
  })
  pendingSpotlights.set(element, pending)
}

// 指针进入时预热并刷新元素边界缓存，后续高频 pointermove 在单帧 rAF 内合批写入 CSS 变量。
export function primeSpotlight(event: PointerEvent<HTMLElement>) {
  if ((event.pointerType && event.pointerType !== 'mouse') || prefersReducedMotion()) return
  ensureLayoutListeners()
  const element = event.currentTarget
  rectCache.set(element, {
    rect: element.getBoundingClientRect(),
    measuredAt: performance.now(),
    epoch: layoutEpoch,
  })
}

// 零重渲染聚光灯指针追踪（公共区）：经 WeakMap 缓存边界并合并至单帧 rAF 写入坐标。
export function updateSpotlightCoords(event: PointerEvent<HTMLElement>) {
  scheduleSpotlight(event, false)
}

// 零重渲染聚光灯指针追踪（管理后台）：同步维护 data-spot-active 激活态。
export function trackSpotlight(event: PointerEvent<HTMLElement>) {
  scheduleSpotlight(event, true)
}

// 指针离开时取消未执行的 rAF、清除边界缓存并关闭聚光灯激活态。
export function clearSpotlight(event: PointerEvent<HTMLElement>) {
  const element = event.currentTarget
  const pending = pendingSpotlights.get(element)
  if (pending) {
    window.cancelAnimationFrame(pending.frameId)
    pendingSpotlights.delete(element)
  }
  rectCache.delete(element)
  delete element.dataset.spotActive
}

export type SlidingThumbGeometry = {
  x: number
  y: number
  width: number
  height: number
  ready: boolean
  animate: boolean
}

// 在绘制前同步测量容器内激活项（[aria-pressed="true"] 或 [aria-current="page"]）的真实几何位置：
// - 切换激活项时同帧启用弹簧过渡（animate: true），消除点击到滑块启动的 1–2 帧延迟；
// - 首次挂载与视口缩放重排时瞬时对齐（transition: 'none'），杜绝跨断点缩放残影与溢出。
export function useSlidingIndicator(
  ref: RefObject<HTMLElement | null>,
  activeKey: string,
  structureKey: string | number | boolean = '',
): CSSProperties {
  const [thumb, setThumb] = useState<SlidingThumbGeometry>({
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    ready: false,
    animate: false,
  })
  const prevKeyRef = useRef<string | null>(null)
  const wasReadyRef = useRef(false)

  const measure = useCallback(
    (animate: boolean) => {
      const container = ref.current
      if (!container) return
      const target = container.querySelector<HTMLElement>('[aria-pressed="true"], [aria-current="page"]')
      if (!target || target.offsetWidth <= 0 || target.offsetHeight <= 0) {
        wasReadyRef.current = false
        delete container.dataset.gliderReady
        setThumb((prev) => (prev.ready ? { ...prev, ready: false, animate: false } : prev))
        return
      }
      const canAnimate = animate && wasReadyRef.current
      wasReadyRef.current = true
      container.dataset.gliderReady = 'true'
      const next: SlidingThumbGeometry = {
        x: target.offsetLeft,
        y: target.offsetTop,
        width: target.offsetWidth,
        height: target.offsetHeight,
        ready: true,
        animate: canAnimate,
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

  useLayoutEffect(() => {
    const shouldAnimate = prevKeyRef.current !== null && prevKeyRef.current !== activeKey
    prevKeyRef.current = activeKey
    measure(shouldAnimate)
  }, [activeKey, structureKey, measure])

  useEffect(() => {
    const container = ref.current
    if (!container) return
    const snap = () => measure(false)
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(snap) : null
    if (observer) {
      observer.observe(container)
      for (const child of Array.from(container.children)) {
        // 仅监听交互选项按钮/链接，排除滑块自身以免过渡变宽时触发 ResizeObserver 中断动画。
        if (child instanceof HTMLElement && child.matches('button, a')) {
          observer.observe(child)
        }
      }
    }
    window.addEventListener('resize', snap, { passive: true })
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', snap)
    }
  }, [structureKey, measure, ref])

  if (!thumb.ready) return { opacity: 0, transition: 'none' }
  return {
    transform: `translate3d(${thumb.x}px, ${thumb.y}px, 0)`,
    width: `${thumb.width}px`,
    height: `${thumb.height}px`,
    opacity: 1,
    ...(thumb.animate ? {} : { transition: 'none' }),
  }
}
