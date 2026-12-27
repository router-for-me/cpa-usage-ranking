import type { Chart, ChartType, TooltipModel } from 'chart.js'

const TOOLTIP_GAP = 14
const VIEWPORT_PADDING = 10
const SIDE_HYSTERESIS_PX = 48
const WIDE_CHART_MIN_WIDTH = 360
const WIDE_CHART_OVERHANG = 16
const RECT_CACHE_TTL_MS = 250

export type TooltipSide = 'left' | 'right'

export interface ParsedTooltipRow {
  label: string | null
  value: string
}

export interface TooltipPositionInput {
  anchorX: number
  anchorY: number
  tipWidth: number
  tipHeight: number
  canvasRect: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom' | 'width' | 'height'>
  viewportWidth: number
  viewportHeight: number
  chartType: string | undefined
  caretX: number
  wasVisible: boolean
  lastSide: TooltipSide
}

export interface TooltipPositionResult {
  x: number
  y: number
  side: TooltipSide
}

export interface ExternalTooltipChart {
  readonly canvas: HTMLCanvasElement
  readonly ctx: CanvasRenderingContext2D | null
  readonly config?: { readonly type?: string }
  readonly data?: { readonly labels?: readonly unknown[] }
  readonly chartArea?: {
    readonly left: number
    readonly right: number
    readonly top: number
    readonly bottom: number
  }
  getActiveElements?: () => unknown[]
  setActiveElements?: (elements: never[]) => void
  draw?: () => void
  tooltip?: {
    getActiveElements?: () => unknown[]
    setActiveElements?: (elements: never[], position: { x: number; y: number }) => void
  } | null
}

interface CachedCanvasRect {
  rect: DOMRect
  measuredAt: number
  epoch: number
}

interface PooledRow {
  row: HTMLLIElement
  swatch: HTMLSpanElement
  label: HTMLSpanElement
  value: HTMLSpanElement
}

interface PooledFooterRow {
  row: HTMLDivElement
  label: HTMLSpanElement
  value: HTMLSpanElement
}

interface HoverOverlay {
  bandEl: HTMLDivElement | null
  guideEl: HTMLDivElement | null
  lineEl: HTMLSpanElement | null
  dotPool: HTMLSpanElement[]
  lastBandWidth: number
  lastBandHeight: number
  lastLineHeight: number
  visible: boolean
}

interface TooltipController {
  chart: ExternalTooltipChart
  root: HTMLDivElement
  card: HTMLDivElement
  titleEl: HTMLDivElement
  titleMainEl: HTMLDivElement
  titleSubEl: HTMLDivElement
  bodyEl: HTMLUListElement
  rowPool: PooledRow[]
  footerEl: HTMLDivElement
  footerPool: PooledFooterRow[]
  resizeObserver: ResizeObserver | null
  cardWidth: number
  cardHeight: number
  visible: boolean
  lastSide: TooltipSide
  lastFingerprint: string
  lastX: number
  lastY: number
  lastCaretX: number
  lastCaretY: number
  lastChartType: string | undefined
  cachedRect: CachedCanvasRect | null
  overlay: HoverOverlay
}

const controllers = new WeakMap<object, TooltipController>()
const visibleControllers = new Set<TooltipController>()

let layoutEpoch = 0
let globalListenersBound = false

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min
  return Math.max(min, Math.min(value, max))
}

function isTransparentColor(value: string): boolean {
  const normalized = value.trim().toLowerCase()
  return !normalized || normalized === 'transparent' || normalized === 'rgba(0, 0, 0, 0)' || normalized === 'rgba(0,0,0,0)'
}

function setTextIfChanged(node: HTMLElement, next: string): void {
  if (node.textContent !== next) {
    node.textContent = next
  }
}

function splitKeyValue(raw: string): ParsedTooltipRow {
  const trimmed = raw.trim()
  const asciiIdx = trimmed.lastIndexOf(': ')
  if (asciiIdx > 0) {
    return {
      label: trimmed.slice(0, asciiIdx).trim(),
      value: trimmed.slice(asciiIdx + 2).trim(),
    }
  }
  const cjkIdx = trimmed.lastIndexOf('：')
  if (cjkIdx > 0 && cjkIdx < trimmed.length - 1) {
    return {
      label: trimmed.slice(0, cjkIdx).trim(),
      value: trimmed.slice(cjkIdx + 1).trim(),
    }
  }
  return { label: null, value: trimmed }
}

export function parseTooltipRow(lines: readonly string[]): ParsedTooltipRow {
  const cleaned = lines.map((line) => line.trim()).filter(Boolean)
  if (cleaned.length === 0) return { label: null, value: '' }
  if (cleaned.length >= 2) {
    const first = cleaned[0]
    if (first.endsWith(':') || first.endsWith('：')) {
      return {
        label: first.slice(0, -1).trim(),
        value: cleaned.slice(1).join(' '),
      }
    }
    return splitKeyValue(cleaned.join(' '))
  }
  return splitKeyValue(cleaned[0])
}

export function computeTooltipPosition({
  anchorX,
  anchorY,
  tipWidth,
  tipHeight,
  canvasRect,
  viewportWidth,
  viewportHeight,
  chartType,
  caretX,
  wasVisible,
  lastSide,
}: TooltipPositionInput): TooltipPositionResult {
  const isWideCartesian = chartType !== 'doughnut' && canvasRect.width >= WIDE_CHART_MIN_WIDTH
  const rightBound = isWideCartesian
    ? Math.min(viewportWidth - VIEWPORT_PADDING, canvasRect.right + WIDE_CHART_OVERHANG)
    : viewportWidth - VIEWPORT_PADDING
  const leftBound = isWideCartesian
    ? Math.max(VIEWPORT_PADDING, canvasRect.left - WIDE_CHART_OVERHANG)
    : VIEWPORT_PADDING

  const rightX = anchorX + TOOLTIP_GAP
  const leftX = anchorX - TOOLTIP_GAP - tipWidth
  const fitsRight = rightX + tipWidth <= rightBound
  const fitsLeft = leftX >= leftBound

  let side: TooltipSide
  if (chartType === 'doughnut') {
    const preferLeft = caretX < canvasRect.width / 2
    if (preferLeft) {
      side = fitsLeft ? 'left' : (fitsRight ? 'right' : 'left')
    } else {
      side = fitsRight ? 'right' : (fitsLeft ? 'left' : 'right')
    }
  } else if (!wasVisible) {
    if (fitsRight) {
      side = 'right'
    } else if (fitsLeft) {
      side = 'left'
    } else {
      side = rightBound - anchorX >= anchorX - leftBound ? 'right' : 'left'
    }
  } else if (lastSide === 'left') {
    // 已在左侧时保留滞回缓冲区，避免相邻柱子文本宽度微小变化导致左右来回跳变。
    const comfortablyFitsRight = rightX + tipWidth + SIDE_HYSTERESIS_PX <= rightBound
    if (!fitsLeft && fitsRight) {
      side = 'right'
    } else if (comfortablyFitsRight) {
      side = 'right'
    } else {
      side = 'left'
    }
  } else if (fitsRight) {
    side = 'right'
  } else if (fitsLeft) {
    side = 'left'
  } else {
    side = rightBound - anchorX >= anchorX - leftBound ? 'right' : 'left'
  }

  const rawX = side === 'right' ? rightX : leftX
  const maxX = Math.max(VIEWPORT_PADDING, viewportWidth - VIEWPORT_PADDING - tipWidth)
  const x = Math.round(clamp(rawX, VIEWPORT_PADDING, maxX))

  const rawY = anchorY - tipHeight / 2
  const viewportMaxY = Math.max(VIEWPORT_PADDING, viewportHeight - VIEWPORT_PADDING - tipHeight)
  let y: number
  if (chartType !== 'doughnut' && canvasRect.height >= tipHeight + 16) {
    const minChartY = Math.max(VIEWPORT_PADDING, canvasRect.top)
    const maxChartY = Math.min(viewportMaxY, canvasRect.bottom - tipHeight)
    y = maxChartY >= minChartY
      ? Math.round(clamp(rawY, minChartY, maxChartY))
      : Math.round(clamp(rawY, VIEWPORT_PADDING, viewportMaxY))
  } else {
    y = Math.round(clamp(rawY, VIEWPORT_PADDING, viewportMaxY))
  }

  return { x, y, side }
}

function hideHoverOverlay(overlay: HoverOverlay): void {
  if (!overlay.visible) return
  overlay.visible = false
  if (overlay.bandEl) {
    overlay.bandEl.style.transition = ''
    overlay.bandEl.dataset.visible = 'false'
  }
  if (overlay.guideEl) {
    overlay.guideEl.dataset.visible = 'false'
  }
}

function updateHoverOverlay<T extends ChartType>(
  controller: TooltipController,
  tooltip: TooltipModel<T>,
  chartType: string | undefined,
  wasVisible: boolean,
): void {
  const { chart, overlay } = controller
  if (chartType !== 'bar' && chartType !== 'line') {
    hideHoverOverlay(overlay)
    return
  }
  const container = chart.canvas.parentElement
  const area = chart.chartArea
  if (!container || !area || area.bottom <= area.top) {
    hideHoverOverlay(overlay)
    return
  }

  const plotTop = Math.round(area.top)
  const plotHeight = Math.max(0, Math.round(area.bottom - area.top))

  if (chartType === 'bar') {
    if (!overlay.bandEl) {
      const band = document.createElement('div')
      band.className = 'insights-chart-hover-band'
      band.dataset.visible = 'false'
      band.setAttribute('aria-hidden', 'true')
      container.prepend(band)
      overlay.bandEl = band
    } else if (overlay.bandEl.parentElement !== container) {
      container.prepend(overlay.bandEl)
    }

    const firstEl = tooltip.dataPoints?.[0]?.element as { width?: number } | undefined
    const barWidth = typeof firstEl?.width === 'number' && Number.isFinite(firstEl.width) && firstEl.width > 0
      ? firstEl.width
      : 16
    const labelCount = chart.data?.labels?.length ?? 0
    const slotWidth = labelCount > 0 ? (area.right - area.left) / labelCount : barWidth + 10
    const bandWidth = Math.round(Math.max(barWidth + 2, Math.min(slotWidth - 2, barWidth + 10)))
    const caretX = Number.isFinite(tooltip.caretX) ? tooltip.caretX : area.left
    const minBandX = Math.round(area.left)
    const maxBandX = Math.max(minBandX, Math.round(area.right - bandWidth))
    const bandX = Math.round(clamp(caretX - bandWidth / 2, minBandX, maxBandX))

    const band = overlay.bandEl
    if (overlay.lastBandWidth !== bandWidth) {
      band.style.width = `${bandWidth}px`
      overlay.lastBandWidth = bandWidth
    }
    if (overlay.lastBandHeight !== plotHeight) {
      band.style.height = `${plotHeight}px`
      overlay.lastBandHeight = plotHeight
    }

    if (!wasVisible || !overlay.visible) {
      band.style.transition = 'none'
      band.style.transform = `translate3d(${bandX}px, ${plotTop}px, 0)`
      overlay.visible = true
      band.dataset.visible = 'true'
    } else {
      band.style.transition = ''
      band.style.transform = `translate3d(${bandX}px, ${plotTop}px, 0)`
    }
    return
  }

  // Line charts: 1px vertical hairline + GPU-positioned active point markers.
  if (!overlay.guideEl) {
    const guide = document.createElement('div')
    guide.className = 'insights-chart-hover-guide'
    guide.dataset.visible = 'false'
    guide.setAttribute('aria-hidden', 'true')

    const line = document.createElement('span')
    line.className = 'insights-chart-hover-line'
    guide.appendChild(line)
    container.appendChild(guide)

    overlay.guideEl = guide
    overlay.lineEl = line
  } else if (overlay.guideEl.parentElement !== container) {
    container.appendChild(overlay.guideEl)
  }

  const line = overlay.lineEl!
  const caretX = Math.round(Number.isFinite(tooltip.caretX) ? tooltip.caretX : area.left)
  if (overlay.lastLineHeight !== plotHeight) {
    line.style.height = `${plotHeight}px`
    overlay.lastLineHeight = plotHeight
  }

  const snap = !wasVisible || !overlay.visible
  line.style.transition = snap ? 'none' : ''
  line.style.transform = `translate3d(${caretX}px, ${plotTop}px, 0)`

  const points = tooltip.dataPoints ?? []
  const labelColors = tooltip.labelColors ?? []
  let activeDotCount = 0

  for (let i = 0; i < points.length; i++) {
    const el = points[i]?.element as { x?: number; y?: number; skip?: boolean } | undefined
    if (!el || el.skip || typeof el.x !== 'number' || typeof el.y !== 'number'
      || !Number.isFinite(el.x) || !Number.isFinite(el.y)) {
      continue
    }

    let dot = overlay.dotPool[activeDotCount]
    if (!dot) {
      dot = document.createElement('span')
      dot.className = 'insights-chart-hover-dot'
      overlay.guideEl.appendChild(dot)
      overlay.dotPool.push(dot)
    }

    const colorMeta = labelColors[i]
    const border = typeof colorMeta?.borderColor === 'string' ? colorMeta.borderColor : ''
    const bg = typeof colorMeta?.backgroundColor === 'string' ? colorMeta.backgroundColor : ''
    const dotColor = (!isTransparentColor(border) ? border : bg) || 'var(--accent)'

    if (dot.style.backgroundColor !== dotColor) {
      dot.style.backgroundColor = dotColor
    }
    dot.hidden = false
    dot.style.transition = snap ? 'none' : ''
    dot.style.transform = `translate3d(${Math.round(el.x)}px, ${Math.round(el.y)}px, 0)`
    activeDotCount += 1
  }

  for (let i = activeDotCount; i < overlay.dotPool.length; i++) {
    overlay.dotPool[i].hidden = true
  }

  overlay.visible = true
  overlay.guideEl.dataset.visible = 'true'
}

function clearChartActive(chart: ExternalTooltipChart): void {
  try {
    const hasActive = typeof chart.getActiveElements === 'function' && chart.getActiveElements().length > 0
    const tooltipActive = chart.tooltip && typeof chart.tooltip.getActiveElements === 'function'
      && chart.tooltip.getActiveElements().length > 0
    if (!hasActive && !tooltipActive) return
    if (typeof chart.setActiveElements === 'function') {
      chart.setActiveElements([])
    }
    if (chart.tooltip && typeof chart.tooltip.setActiveElements === 'function') {
      chart.tooltip.setActiveElements([], { x: 0, y: 0 })
    }
    // 仅在存在 canvas hover 样式（如环形图扇区外扩）时触发重绘；柱/折线图悬停零重绘。
    if (hasActive && typeof chart.draw === 'function' && chart.ctx !== null) {
      chart.draw()
    }
  } catch {
    // 忽略销毁或测试替身中的非完整实例。
  }
}

function hideController(controller: TooltipController, clearActive = false): void {
  hideHoverOverlay(controller.overlay)
  if (!controller.visible) return
  controller.visible = false
  controller.root.style.transition = ''
  controller.root.dataset.visible = 'false'
  visibleControllers.delete(controller)
  if (visibleControllers.size === 0) {
    unbindGlobalListeners()
  }
  if (clearActive) {
    clearChartActive(controller.chart)
  }
}

function handleLayoutInvalidation(): void {
  layoutEpoch += 1
  for (const controller of Array.from(visibleControllers)) {
    controller.cachedRect = null
    hideController(controller, true)
  }
}

function handleGlobalKeyDown(event: KeyboardEvent): void {
  if (event.key !== 'Escape') return
  for (const controller of Array.from(visibleControllers)) {
    hideController(controller, true)
  }
}

function handleWindowBlur(): void {
  for (const controller of Array.from(visibleControllers)) {
    hideController(controller, true)
  }
}

function handleGlobalPointerDown(event: PointerEvent): void {
  const target = event.target instanceof Node ? event.target : null
  for (const controller of Array.from(visibleControllers)) {
    if (!target || !controller.chart.canvas.contains(target)) {
      hideController(controller, true)
    }
  }
}

function handleVisibilityChange(): void {
  if (document.visibilityState === 'hidden') {
    handleWindowBlur()
  }
}

function bindGlobalListeners(): void {
  if (globalListenersBound || typeof window === 'undefined' || typeof document === 'undefined') return
  globalListenersBound = true
  window.addEventListener('scroll', handleLayoutInvalidation, { passive: true, capture: true })
  window.addEventListener('resize', handleLayoutInvalidation, { passive: true })
  window.addEventListener('keydown', handleGlobalKeyDown)
  window.addEventListener('pointerdown', handleGlobalPointerDown, { passive: true, capture: true })
  window.addEventListener('blur', handleWindowBlur)
  document.addEventListener('visibilitychange', handleVisibilityChange)
}

function unbindGlobalListeners(): void {
  if (!globalListenersBound || typeof window === 'undefined' || typeof document === 'undefined') return
  globalListenersBound = false
  window.removeEventListener('scroll', handleLayoutInvalidation, true)
  window.removeEventListener('resize', handleLayoutInvalidation)
  window.removeEventListener('keydown', handleGlobalKeyDown)
  window.removeEventListener('pointerdown', handleGlobalPointerDown, true)
  window.removeEventListener('blur', handleWindowBlur)
  document.removeEventListener('visibilitychange', handleVisibilityChange)
}

function resolveHost(canvas: HTMLCanvasElement): HTMLElement {
  return canvas.closest('dialog') ?? document.body
}

function getCachedCanvasRect(controller: TooltipController, canvas: HTMLCanvasElement): DOMRect {
  const now = performance.now()
  const cached = controller.cachedRect
  if (cached && cached.epoch === layoutEpoch && now - cached.measuredAt < RECT_CACHE_TTL_MS) {
    return cached.rect
  }
  const rect = canvas.getBoundingClientRect()
  controller.cachedRect = { rect, measuredAt: now, epoch: layoutEpoch }
  return rect
}

function applyTooltipPosition(controller: TooltipController, canvasRect: DOMRect, snap: boolean): void {
  const tipWidth = controller.cardWidth > 0 ? controller.cardWidth : 180
  const tipHeight = controller.cardHeight > 0 ? controller.cardHeight : 64
  const caretX = Number.isFinite(controller.lastCaretX) ? controller.lastCaretX : canvasRect.width / 2
  const caretY = Number.isFinite(controller.lastCaretY) ? controller.lastCaretY : canvasRect.height / 2

  const pos = computeTooltipPosition({
    anchorX: canvasRect.left + caretX,
    anchorY: canvasRect.top + caretY,
    tipWidth,
    tipHeight,
    canvasRect,
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
    chartType: controller.lastChartType,
    caretX,
    wasVisible: !snap,
    lastSide: controller.lastSide,
  })

  controller.lastSide = pos.side
  if (controller.root.dataset.side !== pos.side) {
    controller.root.dataset.side = pos.side
  }

  if (snap) {
    controller.root.style.transition = 'none'
    controller.root.style.transform = `translate3d(${pos.x}px, ${pos.y}px, 0)`
    controller.lastX = pos.x
    controller.lastY = pos.y
    return
  }

  if (pos.x !== controller.lastX || pos.y !== controller.lastY) {
    controller.root.style.transition = ''
    controller.root.style.transform = `translate3d(${pos.x}px, ${pos.y}px, 0)`
    controller.lastX = pos.x
    controller.lastY = pos.y
  }
}

function getOrCreateController(chart: ExternalTooltipChart): TooltipController {
  const existing = controllers.get(chart)
  if (existing) return existing

  const root = document.createElement('div')
  root.className = 'insights-chart-tooltip'
  root.dataset.visible = 'false'
  root.dataset.side = 'right'
  root.setAttribute('aria-hidden', 'true')

  const card = document.createElement('div')
  card.className = 'insights-chart-tooltip-card'

  const titleEl = document.createElement('div')
  titleEl.className = 'insights-chart-tooltip-title'
  const titleMainEl = document.createElement('div')
  titleMainEl.className = 'insights-chart-tooltip-title-main'
  const titleSubEl = document.createElement('div')
  titleSubEl.className = 'insights-chart-tooltip-title-sub'
  titleSubEl.hidden = true
  titleEl.append(titleMainEl, titleSubEl)

  const bodyEl = document.createElement('ul')
  bodyEl.className = 'insights-chart-tooltip-body'

  const footerEl = document.createElement('div')
  footerEl.className = 'insights-chart-tooltip-footer'

  card.append(titleEl, bodyEl, footerEl)
  root.appendChild(card)

  const host = resolveHost(chart.canvas)
  host.appendChild(root)

  const controller: TooltipController = {
    chart,
    root,
    card,
    titleEl,
    titleMainEl,
    titleSubEl,
    bodyEl,
    rowPool: [],
    footerEl,
    footerPool: [],
    resizeObserver: null,
    cardWidth: 0,
    cardHeight: 0,
    visible: false,
    lastSide: 'right',
    lastFingerprint: '',
    lastX: Number.NaN,
    lastY: Number.NaN,
    lastCaretX: Number.NaN,
    lastCaretY: Number.NaN,
    lastChartType: undefined,
    cachedRect: null,
    overlay: {
      bandEl: null,
      guideEl: null,
      lineEl: null,
      dotPool: [],
      lastBandWidth: 0,
      lastBandHeight: 0,
      lastLineHeight: 0,
      visible: false,
    },
  }

  // 被动跟踪浮层卡片尺寸变化，悬停切柱期间零同步 offsetWidth/offsetHeight 强制回流。
  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (!entry) return
      const borderBox = entry.borderBoxSize?.[0]
      const nextW = borderBox ? Math.round(borderBox.inlineSize) : Math.round(entry.contentRect.width)
      const nextH = borderBox ? Math.round(borderBox.blockSize) : Math.round(entry.contentRect.height)
      if (nextW <= 0 || nextH <= 0) return
      const changed = nextW !== controller.cardWidth || nextH !== controller.cardHeight
      controller.cardWidth = nextW
      controller.cardHeight = nextH
      if (changed && controller.visible && controller.chart.canvas.isConnected) {
        const rect = getCachedCanvasRect(controller, controller.chart.canvas)
        if (rect.width > 0 && rect.height > 0) {
          applyTooltipPosition(controller, rect, false)
        }
      }
    })
    ro.observe(card)
    controller.resizeObserver = ro
  }

  controllers.set(chart, controller)
  return controller
}

function getOrCreateRow(controller: TooltipController, index: number): PooledRow {
  const existing = controller.rowPool[index]
  if (existing) return existing

  const row = document.createElement('li')
  row.className = 'insights-chart-tooltip-row'

  const swatch = document.createElement('span')
  swatch.className = 'insights-chart-tooltip-swatch'

  const label = document.createElement('span')
  label.className = 'insights-chart-tooltip-label'

  const value = document.createElement('span')
  value.className = 'insights-chart-tooltip-value'

  row.append(swatch, label, value)
  controller.bodyEl.appendChild(row)

  const pooled: PooledRow = { row, swatch, label, value }
  controller.rowPool.push(pooled)
  return pooled
}

function getOrCreateFooterRow(controller: TooltipController, index: number): PooledFooterRow {
  const existing = controller.footerPool[index]
  if (existing) return existing

  const row = document.createElement('div')
  row.className = 'insights-chart-tooltip-footer-row'

  const label = document.createElement('span')
  label.className = 'insights-chart-tooltip-footer-label'

  const value = document.createElement('span')
  value.className = 'insights-chart-tooltip-footer-value'

  row.append(label, value)
  controller.footerEl.appendChild(row)

  const pooled: PooledFooterRow = { row, label, value }
  controller.footerPool.push(pooled)
  return pooled
}

function renderTooltipContent<T extends ChartType>(
  controller: TooltipController,
  tooltip: TooltipModel<T>,
  solidBackground: boolean,
): boolean {
  const titleLines = tooltip.title ?? []
  const bodyItems = tooltip.body ?? []
  const footerLines = tooltip.footer ?? []
  const labelColors = tooltip.labelColors ?? []
  const displayColors = tooltip.options?.displayColors !== false

  const hasBody = bodyItems.some((item) => item.lines.some((line) => line.trim().length > 0))
  const hasTitle = titleLines.some((line) => line.trim().length > 0)
  const hasFooter = footerLines.some((line) => line.trim().length > 0)
  if (!hasTitle && !hasBody && !hasFooter) {
    return false
  }

  const fingerprintParts: string[] = [solidBackground ? '1' : '0', displayColors ? '1' : '0']
  for (const line of titleLines) fingerprintParts.push(`T:${line}`)
  for (let i = 0; i < bodyItems.length; i++) {
    const color = labelColors[i]
    const bg = typeof color?.backgroundColor === 'string' ? color.backgroundColor : ''
    const border = typeof color?.borderColor === 'string' ? color.borderColor : ''
    fingerprintParts.push(`B:${bg}|${border}|${bodyItems[i].lines.join('\n')}`)
  }
  for (const line of footerLines) fingerprintParts.push(`F:${line}`)
  const fingerprint = fingerprintParts.join('\u001f')

  if (controller.lastFingerprint === fingerprint) {
    return true
  }
  controller.lastFingerprint = fingerprint

  if (solidBackground) {
    if (controller.root.dataset.solid !== 'true') controller.root.dataset.solid = 'true'
  } else if ('solid' in controller.root.dataset) {
    delete controller.root.dataset.solid
  }

  // Title (pooled)
  if (hasTitle) {
    const cleanedTitle = titleLines.map((l) => l.trim()).filter(Boolean)
    setTextIfChanged(controller.titleMainEl, cleanedTitle[0] ?? '')
    const subText = cleanedTitle.slice(1).join(' · ')
    if (subText) {
      setTextIfChanged(controller.titleSubEl, subText)
      controller.titleSubEl.hidden = false
    } else {
      controller.titleSubEl.hidden = true
    }
    controller.titleEl.hidden = false
  } else {
    controller.titleEl.hidden = true
  }

  // Body rows (pooled, zero createElement/replaceChildren on hover sweep)
  if (hasBody) {
    let usedRows = 0
    for (let i = 0; i < bodyItems.length; i++) {
      const parsed = parseTooltipRow(bodyItems[i].lines)
      if (!parsed.label && !parsed.value) continue
      const pooled = getOrCreateRow(controller, usedRows)
      usedRows += 1

      pooled.row.hidden = false
      const hasLabel = parsed.label !== null
      const expectedClass = hasLabel
        ? 'insights-chart-tooltip-row'
        : 'insights-chart-tooltip-row insights-chart-tooltip-row--solo'
      if (pooled.row.className !== expectedClass) {
        pooled.row.className = expectedClass
      }

      const colorMeta = displayColors ? labelColors[i] : undefined
      if (colorMeta) {
        pooled.swatch.hidden = false
        const bg = typeof colorMeta.backgroundColor === 'string' ? colorMeta.backgroundColor : ''
        const border = typeof colorMeta.borderColor === 'string' ? colorMeta.borderColor : ''
        if (pooled.swatch.style.backgroundColor !== bg) {
          pooled.swatch.style.backgroundColor = bg
        }
        const nextRing = !solidBackground && border && !isTransparentColor(border) && border !== bg
          ? `inset 0 0 0 1.5px ${border}`
          : ''
        if (pooled.swatch.style.boxShadow !== nextRing) {
          pooled.swatch.style.boxShadow = nextRing
        }
      } else {
        pooled.swatch.hidden = true
      }

      if (hasLabel) {
        pooled.label.hidden = false
        setTextIfChanged(pooled.label, parsed.label!)
      } else {
        pooled.label.hidden = true
      }
      setTextIfChanged(pooled.value, parsed.value)
    }

    for (let i = usedRows; i < controller.rowPool.length; i++) {
      controller.rowPool[i].row.hidden = true
    }
    controller.bodyEl.hidden = usedRows === 0
  } else {
    for (let i = 0; i < controller.rowPool.length; i++) {
      controller.rowPool[i].row.hidden = true
    }
    controller.bodyEl.hidden = true
  }

  // Footer (pooled)
  if (hasFooter) {
    let usedFooter = 0
    for (let i = 0; i < footerLines.length; i++) {
      const parsed = splitKeyValue(footerLines[i])
      if (!parsed.label && !parsed.value) continue
      const pooled = getOrCreateFooterRow(controller, usedFooter)
      usedFooter += 1

      pooled.row.hidden = false
      if (parsed.label !== null) {
        pooled.label.hidden = false
        setTextIfChanged(pooled.label, parsed.label)
      } else {
        pooled.label.hidden = true
      }
      setTextIfChanged(pooled.value, parsed.value)
    }
    for (let i = usedFooter; i < controller.footerPool.length; i++) {
      controller.footerPool[i].row.hidden = true
    }
    controller.footerEl.hidden = usedFooter === 0
  } else {
    for (let i = 0; i < controller.footerPool.length; i++) {
      controller.footerPool[i].row.hidden = true
    }
    controller.footerEl.hidden = true
  }

  return true
}

export function insightsExternalTooltip<T extends ChartType>(context: {
  chart: Chart<T> | ExternalTooltipChart
  tooltip: TooltipModel<T>
}): void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return
  const { tooltip } = context
  const chart = context.chart as ExternalTooltipChart
  const canvas = chart.canvas
  if (!canvas || !canvas.isConnected) {
    const existing = controllers.get(chart)
    if (existing) hideController(existing)
    return
  }

  if (tooltip.opacity === 0 || !Number.isFinite(tooltip.caretX) || !Number.isFinite(tooltip.caretY)) {
    const existing = controllers.get(chart)
    if (existing) hideController(existing)
    return
  }

  const controller = getOrCreateController(chart)
  // 同一时刻页面上只展示一个图表浮层，避免触屏点选或跨图快速移动后残留上一张图的提示。
  for (const other of Array.from(visibleControllers)) {
    if (other !== controller) {
      hideController(other, true)
    }
  }
  const host = resolveHost(canvas)
  if (controller.root.parentElement !== host) {
    host.appendChild(controller.root)
  }

  const canvasRect = getCachedCanvasRect(controller, canvas)
  if (canvasRect.width <= 0 || canvasRect.height <= 0) {
    hideController(controller)
    return
  }

  const chartType = chart.config?.type
  const solidBackground = chartType === 'doughnut'
  const hasContent = renderTooltipContent(controller, tooltip, solidBackground)
  if (!hasContent) {
    hideController(controller)
    return
  }

  const wasVisible = controller.visible
  controller.lastCaretX = tooltip.caretX
  controller.lastCaretY = tooltip.caretY
  controller.lastChartType = chartType

  // 仅在首次未拿到 ResizeObserver 尺寸时同步测量一次（同时确立初始隐藏态以触发首次淡入）。
  if (controller.cardWidth === 0 || controller.cardHeight === 0) {
    controller.cardWidth = controller.card.offsetWidth || 180
    controller.cardHeight = controller.card.offsetHeight || 64
  }

  updateHoverOverlay(controller, tooltip, chartType, wasVisible)
  applyTooltipPosition(controller, canvasRect, !wasVisible)

  if (!wasVisible) {
    controller.visible = true
    controller.root.dataset.visible = 'true'
    visibleControllers.add(controller)
    bindGlobalListeners()
  }
}

export function invalidateTooltipCanvasRect(chart: object): void {
  const controller = controllers.get(chart)
  if (controller) {
    controller.cachedRect = null
  }
}

export function dismissExternalTooltip(chart: object): void {
  const controller = controllers.get(chart)
  if (controller) {
    controller.cachedRect = null
    hideController(controller)
  }
}

export function dismissAllExternalTooltips(): void {
  layoutEpoch += 1
  for (const controller of Array.from(visibleControllers)) {
    controller.cachedRect = null
    hideController(controller, true)
  }
}

export function destroyExternalTooltip(chart: object): void {
  const controller = controllers.get(chart)
  if (!controller) return
  visibleControllers.delete(controller)
  if (visibleControllers.size === 0) {
    unbindGlobalListeners()
  }
  controller.resizeObserver?.disconnect()
  controller.overlay.bandEl?.remove()
  controller.overlay.guideEl?.remove()
  controller.root.remove()
  controllers.delete(chart)
}
