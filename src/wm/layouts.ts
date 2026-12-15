import {
  ResizeEdge,
  type ResizeEdgeValue,
  type ViewportMetrics,
  type WindowConstraints,
  type WindowRect,
} from './contract'

export const LayoutConst = {
  MobileBreakpointPx: 720,
  MobileBarHeightPx: 44,
  DesktopGapPx: 12,
  DesktopPaddingPx: 12,
  TitleBarHeightPx: 32,
  CascadeStepPx: 28,
  DefaultFloatWidthPx: 680,
  DefaultFloatHeightPx: 460,
  MinVisibleTitlePx: 80,
} as const

export function computeWorkArea(viewport: ViewportMetrics): WindowRect {
  const x = Math.max(0, Math.round(viewport.safeLeft))
  const y = Math.max(0, Math.round(viewport.safeTop))
  const width = Math.max(1, Math.round(viewport.width - viewport.safeLeft - viewport.safeRight))
  const height = Math.max(
    1,
    Math.round(
      viewport.height - viewport.safeTop - viewport.safeBottom - viewport.keyboardInsetBottom,
    ),
  )
  return { x, y, width, height }
}

export function isMobileViewport(viewport: ViewportMetrics): boolean {
  return viewport.width < LayoutConst.MobileBreakpointPx
}

export function clampSizeToConstraints(
  width: number,
  height: number,
  constraints: WindowConstraints,
): { width: number; height: number } {
  const minW = Math.max(1, constraints.minWidth)
  const minH = Math.max(1, constraints.minHeight)
  let nextW = Math.max(minW, Math.round(width))
  let nextH = Math.max(minH, Math.round(height))
  if (constraints.maxWidth > 0) nextW = Math.min(nextW, Math.max(minW, constraints.maxWidth))
  if (constraints.maxHeight > 0) nextH = Math.min(nextH, Math.max(minH, constraints.maxHeight))
  return { width: nextW, height: nextH }
}

export class FloatingLayoutState {
  readonly #rects = new Map<string, WindowRect>()
  readonly #zOrder: string[] = []
  #cascadeIndex = 0

  getRect(id: string): WindowRect | undefined {
    return this.#rects.get(id)
  }

  getZOrder(): readonly string[] {
    return this.#zOrder
  }

  ensureWindow(
    id: string,
    workArea: WindowRect,
    constraints: WindowConstraints,
    preferred?: {
      readonly width: number
      readonly height: number
      readonly fullWorkArea?: boolean
    },
  ): WindowRect {
    const existing = this.#rects.get(id)
    if (existing) return existing
    if (preferred?.fullWorkArea) {
      const rect: WindowRect = {
        x: workArea.x,
        y: workArea.y,
        width: workArea.width,
        height: workArea.height,
      }
      this.#rects.set(id, rect)
      this.#zOrder.unshift(id)
      return rect
    }
    const baseW =
      preferred && preferred.width > 0
        ? preferred.width
        : Math.min(LayoutConst.DefaultFloatWidthPx, Math.max(240, workArea.width - 48))
    const baseH =
      preferred && preferred.height > 0
        ? preferred.height
        : Math.min(LayoutConst.DefaultFloatHeightPx, Math.max(200, workArea.height - 48))
    const desired = clampSizeToConstraints(baseW, baseH, constraints)
    const offset = (this.#cascadeIndex++ % 8) * LayoutConst.CascadeStepPx
    const originOffset = 48 + offset
    const maxX = Math.max(workArea.x, workArea.x + workArea.width - desired.width)
    const maxY = Math.max(workArea.y, workArea.y + workArea.height - desired.height)
    const rect: WindowRect = {
      x: Math.min(workArea.x + originOffset, maxX),
      y: Math.min(workArea.y + originOffset, maxY),
      width: desired.width,
      height: desired.height,
    }
    this.#rects.set(id, rect)
    this.#zOrder.push(id)
    return rect
  }

  /**
   * Resizes a window to a new preferred size in place, clamped like `ensureWindow`, so a frame
   * keeps one size however it is recomputed.
   */
  followPreferred(
    id: string,
    preferred: { readonly width: number; readonly height: number },
    constraints: WindowConstraints,
  ): void {
    const existing = this.#rects.get(id)
    if (!existing) return
    const size = clampSizeToConstraints(preferred.width, preferred.height, constraints)
    this.#rects.set(id, { x: existing.x, y: existing.y, width: size.width, height: size.height })
  }

  setRect(id: string, rect: WindowRect): void {
    this.#rects.set(id, rect)
    if (!this.#zOrder.includes(id)) this.#zOrder.push(id)
  }

  raise(id: string): void {
    const idx = this.#zOrder.indexOf(id)
    if (idx < 0 || idx === this.#zOrder.length - 1) return
    this.#zOrder.splice(idx, 1)
    this.#zOrder.push(id)
  }

  move(id: string, dx: number, dy: number, workArea: WindowRect): WindowRect | undefined {
    const rect = this.#rects.get(id)
    if (!rect) return undefined
    const minX = workArea.x - rect.width + LayoutConst.MinVisibleTitlePx
    const maxX = workArea.x + workArea.width - LayoutConst.MinVisibleTitlePx
    const minY = workArea.y
    const maxY = Math.max(minY, workArea.y + workArea.height - LayoutConst.TitleBarHeightPx)
    const next: WindowRect = {
      x: Math.round(Math.min(maxX, Math.max(minX, rect.x + dx))),
      y: Math.round(Math.min(maxY, Math.max(minY, rect.y + dy))),
      width: rect.width,
      height: rect.height,
    }
    this.#rects.set(id, next)
    return next
  }

  resize(
    id: string,
    edge: ResizeEdgeValue,
    dx: number,
    dy: number,
    constraints: WindowConstraints,
  ): WindowRect | undefined {
    const rect = this.#rects.get(id)
    if (!rect) return undefined
    const leftEdge = (edge & ResizeEdge.Left) !== 0
    const rightEdge = (edge & ResizeEdge.Right) !== 0
    const topEdge = (edge & ResizeEdge.Top) !== 0
    const bottomEdge = (edge & ResizeEdge.Bottom) !== 0

    let rawW = rect.width
    if (leftEdge) rawW = rect.width - dx
    if (rightEdge) rawW = rect.width + dx
    let rawH = rect.height
    if (topEdge) rawH = rect.height - dy
    if (bottomEdge) rawH = rect.height + dy
    const clamped = clampSizeToConstraints(rawW, rawH, constraints)
    const nextX = leftEdge ? rect.x + (rect.width - clamped.width) : rect.x
    const nextY = topEdge ? rect.y + (rect.height - clamped.height) : rect.y
    const next: WindowRect = {
      x: Math.round(nextX),
      y: Math.round(nextY),
      width: clamped.width,
      height: clamped.height,
    }
    this.#rects.set(id, next)
    return next
  }

  remove(id: string): void {
    this.#rects.delete(id)
    const idx = this.#zOrder.indexOf(id)
    if (idx >= 0) this.#zOrder.splice(idx, 1)
  }
}

export const SCROLL_WIDTH_PRESETS = [0.35, 0.5, 0.67, 1] as const

export interface ScrollingLayoutResult {
  readonly rects: ReadonlyMap<string, WindowRect>
  readonly totalWidth: number
  readonly scrollLeftForFocus: number
}

export function computeScrollingColumns(
  windowIds: readonly string[],
  focusedId: string | null,
  workArea: WindowRect,
  widthFractions: ReadonlyMap<string, number>,
  gap: number = LayoutConst.DesktopGapPx,
): ScrollingLayoutResult {
  const rects = new Map<string, WindowRect>()
  const pad = LayoutConst.DesktopPaddingPx
  const colHeight = Math.max(120, workArea.height - pad * 2)
  const usableWidth = Math.max(200, workArea.width - pad * 2)
  let cursorX = workArea.x + pad
  let scrollLeftForFocus = 0

  for (const id of windowIds) {
    const frac = widthFractions.get(id) ?? 0.5
    const width = Math.max(240, Math.round(usableWidth * frac))
    const rect: WindowRect = { x: cursorX, y: workArea.y + pad, width, height: colHeight }
    rects.set(id, rect)
    if (id === focusedId) {
      const centerTarget = cursorX - workArea.x - Math.round((workArea.width - width) / 2)
      scrollLeftForFocus = Math.max(0, centerTarget)
    }
    cursorX += width + gap
  }

  const totalWidth = Math.max(workArea.width, cursorX - workArea.x - gap + pad)
  const maxScroll = Math.max(0, totalWidth - workArea.width)
  return {
    rects,
    totalWidth,
    scrollLeftForFocus: Math.min(scrollLeftForFocus, maxScroll),
  }
}

export const SplitAxis = {
  Horizontal: 'horizontal',
  Vertical: 'vertical',
} as const

export type SplitAxisValue = (typeof SplitAxis)[keyof typeof SplitAxis]

export type SplitNode =
  | { readonly kind: 'leaf'; readonly windowId: string }
  | {
      readonly kind: 'branch'
      readonly axis: SplitAxisValue
      ratio: number
      first: SplitNode
      second: SplitNode
    }

export class TilingSplitTree {
  #root: SplitNode | null = null

  get root(): SplitNode | null {
    return this.#root
  }

  insert(windowId: string, targetId: string | null, workArea: WindowRect): void {
    if (this.contains(windowId)) return
    if (this.#root === null) {
      this.#root = { kind: 'leaf', windowId }
      return
    }
    const rects = this.computeRects(workArea, 0)
    const anchor =
      targetId && this.contains(targetId) ? targetId : largestLeafId(rects, firstLeafId(this.#root))
    const anchorRect = rects.get(anchor) ?? workArea
    const axis: SplitAxisValue =
      anchorRect.width >= anchorRect.height ? SplitAxis.Horizontal : SplitAxis.Vertical
    this.#root = splitLeaf(this.#root, anchor, windowId, axis)
  }

  remove(windowId: string): void {
    if (!this.#root) return
    this.#root = removeLeaf(this.#root, windowId)
  }

  contains(windowId: string): boolean {
    return this.#root !== null && nodeContains(this.#root, windowId)
  }

  computeRects(
    workArea: WindowRect,
    gap: number = LayoutConst.DesktopGapPx,
  ): Map<string, WindowRect> {
    const out = new Map<string, WindowRect>()
    if (!this.#root) return out
    const pad = gap > 0 ? LayoutConst.DesktopPaddingPx : 0
    const inner: WindowRect = {
      x: workArea.x + pad,
      y: workArea.y + pad,
      width: Math.max(1, workArea.width - pad * 2),
      height: Math.max(1, workArea.height - pad * 2),
    }
    layoutNode(this.#root, inner, gap, out)
    return out
  }
}

function firstLeafId(node: SplitNode): string {
  if (node.kind === 'leaf') return node.windowId
  return firstLeafId(node.first)
}

function largestLeafId(rects: ReadonlyMap<string, WindowRect>, fallback: string): string {
  let bestId = fallback
  let bestArea = -1
  for (const [id, rect] of rects) {
    const area = rect.width * rect.height
    if (area > bestArea) {
      bestArea = area
      bestId = id
    }
  }
  return bestId
}

function nodeContains(node: SplitNode, id: string): boolean {
  if (node.kind === 'leaf') return node.windowId === id
  return nodeContains(node.first, id) || nodeContains(node.second, id)
}

function splitLeaf(
  node: SplitNode,
  targetId: string,
  newId: string,
  axis: SplitAxisValue,
): SplitNode {
  if (node.kind === 'leaf') {
    if (node.windowId !== targetId) return node
    return {
      kind: 'branch',
      axis,
      ratio: 0.5,
      first: node,
      second: { kind: 'leaf', windowId: newId },
    }
  }
  node.first = splitLeaf(node.first, targetId, newId, axis)
  node.second = splitLeaf(node.second, targetId, newId, axis)
  return node
}

function removeLeaf(node: SplitNode, targetId: string): SplitNode | null {
  if (node.kind === 'leaf') {
    return node.windowId === targetId ? null : node
  }
  const nextFirst = removeLeaf(node.first, targetId)
  const nextSecond = removeLeaf(node.second, targetId)
  if (nextFirst === null) return nextSecond
  if (nextSecond === null) return nextFirst
  node.first = nextFirst
  node.second = nextSecond
  return node
}

function layoutNode(
  node: SplitNode,
  area: WindowRect,
  gap: number,
  out: Map<string, WindowRect>,
): void {
  if (node.kind === 'leaf') {
    out.set(node.windowId, area)
    return
  }
  if (node.axis === SplitAxis.Horizontal) {
    const firstW = Math.max(1, Math.round((area.width - gap) * node.ratio))
    const secondW = Math.max(1, area.width - gap - firstW)
    layoutNode(node.first, { x: area.x, y: area.y, width: firstW, height: area.height }, gap, out)
    layoutNode(
      node.second,
      { x: area.x + firstW + gap, y: area.y, width: secondW, height: area.height },
      gap,
      out,
    )
    return
  }
  const firstH = Math.max(1, Math.round((area.height - gap) * node.ratio))
  const secondH = Math.max(1, area.height - gap - firstH)
  layoutNode(node.first, { x: area.x, y: area.y, width: area.width, height: firstH }, gap, out)
  layoutNode(
    node.second,
    { x: area.x, y: area.y + firstH + gap, width: area.width, height: secondH },
    gap,
    out,
  )
}

export interface MobileLayoutResult {
  readonly activeId: string | null
  readonly contentRect: WindowRect
  readonly switcherRect: WindowRect
}

export function computeMobileLayout(
  windowIds: readonly string[],
  focusedId: string | null,
  viewport: ViewportMetrics,
): MobileLayoutResult {
  const work = computeWorkArea(viewport)
  const showBar = windowIds.length > 1
  const barH = showBar ? Math.min(LayoutConst.MobileBarHeightPx, Math.floor(work.height / 4)) : 0
  const fallbackId = windowIds.length > 0 ? windowIds[windowIds.length - 1]! : null
  const activeId = focusedId && windowIds.includes(focusedId) ? focusedId : fallbackId
  return {
    activeId,
    contentRect: {
      x: work.x,
      y: work.y,
      width: work.width,
      height: Math.max(1, work.height - barH),
    },
    switcherRect: {
      x: work.x,
      y: work.y + Math.max(1, work.height - barH),
      width: work.width,
      height: barH,
    },
  }
}
