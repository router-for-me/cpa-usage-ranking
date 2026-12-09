import { useCallback, useEffect, useLayoutEffect, useRef, type PointerEvent, type RefObject } from 'react'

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

type ItemGeometry = {
  x: number
  y: number
  width: number
  height: number
}

const RECT_CACHE_TTL_MS = 150
const rectCache = new WeakMap<HTMLElement, CachedRect>()
const pendingSpotlights = new WeakMap<HTMLElement, PendingSpotlight>()
let layoutEpoch = 0
let layoutListenersBound = false
let cachedMatchMediaFn: typeof window.matchMedia | null = null
let cachedReducedMotionQuery: MediaQueryList | null = null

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
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  if (cachedMatchMediaFn !== window.matchMedia) {
    cachedMatchMediaFn = window.matchMedia
    cachedReducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)')
  }
  return Boolean(cachedReducedMotionQuery?.matches)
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

// 指针进入时预热并刷新元素边界缓存，后续高频 pointermove 在单帧 rAF 内合批写入坐标，由纯 GPU transform 移动光斑。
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

// 零 React 重渲染、零 width/height 布局过渡的物理滑块：
// - 直接写入 thumb DOM 样式，避免切 Tab 时引发整棵组件树同步二次渲染；
// - 缓存选项几何并在尺寸变化时以纯 GPU FLIP（Web Animations API transform）过渡，杜绝强制同步回流与每帧布局重排。
export function useSlidingIndicator(
  containerRef: RefObject<HTMLElement | null>,
  thumbRef: RefObject<HTMLElement | null>,
  activeKey: string,
  layoutKey: string | number | boolean = '',
): void {
  const prevKeyRef = useRef<string | null>(null)
  const prevLayoutRef = useRef<string | number | boolean | null>(null)
  const prevRectRef = useRef<ItemGeometry | null>(null)
  const geometryCacheRef = useRef<Map<HTMLElement, ItemGeometry>>(new Map())
  const activeAnimRef = useRef<Animation | null>(null)

  const measure = useCallback(
    (animate: boolean, forceMeasure: boolean) => {
      const container = containerRef.current
      const thumb = thumbRef.current
      if (!container || !thumb) return

      if (forceMeasure || geometryCacheRef.current.size === 0) {
        geometryCacheRef.current.clear()
        // 首次挂载或尺寸变化时批量缓存容器内所有选项的几何坐标，后续切 Tab 零同步回流读取。
        for (const child of Array.from(container.children)) {
          if (child instanceof HTMLElement && child.matches('button, a')) {
            const w = child.offsetWidth
            const h = child.offsetHeight
            if (w > 0 && h > 0) {
              geometryCacheRef.current.set(child, {
                x: child.offsetLeft,
                y: child.offsetTop,
                width: w,
                height: h,
              })
            }
          }
        }
      }

      const target = container.querySelector<HTMLElement>('[aria-pressed="true"], [aria-current="page"]')
      if (!target) {
        prevRectRef.current = null
        delete container.dataset.gliderReady
        activeAnimRef.current?.cancel()
        activeAnimRef.current = null
        thumb.style.transition = 'none'
        thumb.style.opacity = '0'
        return
      }

      let next = geometryCacheRef.current.get(target)
      if (!next) {
        const width = target.offsetWidth
        const height = target.offsetHeight
        if (width <= 0 || height <= 0) {
          prevRectRef.current = null
          delete container.dataset.gliderReady
          activeAnimRef.current?.cancel()
          activeAnimRef.current = null
          thumb.style.transition = 'none'
          thumb.style.opacity = '0'
          return
        }
        next = { x: target.offsetLeft, y: target.offsetTop, width, height }
        geometryCacheRef.current.set(target, next)
      }

      const prev = prevRectRef.current
      const canAnimate = animate && prev !== null && !prefersReducedMotion()
      prevRectRef.current = next
      container.dataset.gliderReady = 'true'

      const widthChanged = prev !== null && (prev.width !== next.width || prev.height !== next.height)
      const moved = prev !== null && (prev.x !== next.x || prev.y !== next.y || widthChanged)

      activeAnimRef.current?.cancel()
      activeAnimRef.current = null

      thumb.style.width = `${next.width}px`
      thumb.style.height = `${next.height}px`
      thumb.style.opacity = '1'

      if (!canAnimate || !moved) {
        thumb.style.transition = 'none'
        thumb.style.transform = `translate3d(${next.x}px, ${next.y}px, 0)`
        return
      }

      thumb.style.transition = ''
      thumb.style.transform = `translate3d(${next.x}px, ${next.y}px, 0)`

      // 当选项宽度/高度不同（如 EN/中文、列表/卡片、后台导航）时，用纯 GPU FLIP scale 过渡，不触发布局动画。
      if (widthChanged && prev && typeof thumb.animate === 'function') {
        const sx = prev.width / next.width
        const sy = prev.height / next.height
        activeAnimRef.current = thumb.animate(
          [
            { transform: `translate3d(${prev.x}px, ${prev.y}px, 0) scale(${sx}, ${sy})` },
            { transform: `translate3d(${next.x}px, ${next.y}px, 0) scale(1, 1)` },
          ],
          { duration: 260, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
        )
      }
    },
    [containerRef, thumbRef],
  )

  useLayoutEffect(() => {
    const prevKey = prevKeyRef.current
    const layoutChanged = prevLayoutRef.current !== null && prevLayoutRef.current !== layoutKey
    const shouldAnimate = prevKey !== null && !layoutChanged && prevKey !== activeKey
    const forceMeasure = prevKey === null || layoutChanged
    prevKeyRef.current = activeKey
    prevLayoutRef.current = layoutKey
    measure(shouldAnimate, forceMeasure)
  }, [activeKey, layoutKey, measure])

  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    const snap = () => measure(false, true)
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(snap) : null
    if (observer) {
      observer.observe(container)
      for (const child of Array.from(container.children)) {
        // 仅监听交互选项按钮/链接，排除滑块自身以免测量干扰动画。
        if (child instanceof HTMLElement && child.matches('button, a')) {
          observer.observe(child)
        }
      }
    }
    window.addEventListener('resize', snap, { passive: true })
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', snap)
      activeAnimRef.current?.cancel()
      activeAnimRef.current = null
    }
  }, [layoutKey, measure, containerRef])
}
