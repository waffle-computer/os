import {
  ResizeEdge,
  WindowKind,
  type ResizeEdgeValue,
  type WindowConstraints,
  type WindowRect,
} from '../contract'
import {
  DestinationKind,
  Direction,
  WmCommandKind,
  type DirectionValue,
  type Drop,
  type RegionValue,
} from './commands'
import type { WindowView } from './frame'
import {
  clampSizeToConstraints,
  LayoutConst,
  sameRect,
  sameSize,
  type Point,
  type Size,
} from './geometry'
import { fillPlacement, frameHeight, requestedFill, titleHeight } from './layout-fill'
import { SplitAxis, type SplitAxisValue } from './layout-tiling'
import {
  Presentation,
  WindowFill,
  type OutputPolicyInput,
  type Placement,
  type PolicyResult,
  type ResizeAnchor,
  type WmWindow,
} from './model'
import { regionAt, regionRect } from './regions'

export interface FloatingPreferred {
  readonly width: number
  readonly height: number
}

const MAX_CASCADE_SLOTS = 8
const MIN_DEFAULT_WIDTH = 240
const MIN_DEFAULT_HEIGHT = 200
const DEFAULT_MARGIN = 48

/** The first window on an empty output opens centered at this share of the work area… */
const FIRST_WINDOW_FRACTION = 0.7
/** …and at most this size. */
const FIRST_WINDOW_MAX_WIDTH = 960
const FIRST_WINDOW_MAX_HEIGHT = 640

function centeredRect(workArea: WindowRect, size: Size): WindowRect {
  return {
    x: Math.round(workArea.x + Math.max(0, (workArea.width - size.width) / 2)),
    y: Math.round(workArea.y + Math.max(0, (workArea.height - size.height) / 2)),
    width: size.width,
    height: size.height,
  }
}

function firstWindowSize(workArea: WindowRect, preferred: FloatingPreferred | undefined): Size {
  if (preferred && preferred.width > 0 && preferred.height > 0) return preferred
  return {
    width: Math.min(FIRST_WINDOW_MAX_WIDTH, Math.round(workArea.width * FIRST_WINDOW_FRACTION)),
    height: Math.min(FIRST_WINDOW_MAX_HEIGHT, Math.round(workArea.height * FIRST_WINDOW_FRACTION)),
  }
}

/**
 * Where each window floats, and at what size: the last one the user, a restored session or the
 * window's own client chose. Other layouts leave it alone, so a window comes back to it.
 */
export class FloatingLayoutState {
  readonly #rects = new Map<string, { readonly rect: WindowRect; readonly placedIn?: WindowRect }>()
  readonly #zOrder: string[] = []
  #front: { readonly id: string; readonly zIndex: number } | null = null
  #cascadeIndex = 0
  #revision = 0
  readonly titleBarHeightPx: number

  constructor(titleBarHeightPx: number = LayoutConst.TitleBarHeightPx) {
    this.titleBarHeightPx = titleBarHeightPx
  }

  fork(): FloatingLayoutState {
    const staged = new FloatingLayoutState(this.titleBarHeightPx)
    for (const [id, rect] of this.#rects) staged.#rects.set(id, rect)
    for (const id of this.#zOrder) staged.#zOrder.push(id)
    staged.#front = this.#front
    staged.#cascadeIndex = this.#cascadeIndex
    staged.#revision = this.#revision
    return staged
  }

  /** Keep the foreground frame at its exact rank while a lower client is on another output. */
  holdFront(front: { readonly id: string; readonly zIndex: number } | null): void {
    this.#front = front && { id: front.id, zIndex: front.zIndex }
  }

  frontRank(id: string, rank: number): number {
    return this.#front?.id === id ? Math.max(rank, this.#front.zIndex) : rank
  }

  /** Bumps whenever a stored rect changes (z-order is not persisted). */
  get revision(): number {
    return this.#revision
  }

  getRect(id: string): WindowRect | undefined {
    return this.#rects.get(id)?.rect
  }

  /** The work area of an explicit placement, which may leave part of an app offscreen. */
  placedIn(id: string): WindowRect | undefined {
    return this.#rects.get(id)?.placedIn
  }

  getZOrder(): readonly string[] {
    return this.#zOrder
  }

  ensureWindow(
    id: string,
    workArea: WindowRect,
    constraints: WindowConstraints,
    preferred?: FloatingPreferred,
  ): WindowRect {
    const existing = this.getRect(id)
    if (existing) return existing
    const size = this.#initialSize(workArea, constraints, preferred)
    const rect =
      this.#rects.size === 0
        ? centeredRect(workArea, size)
        : { ...this.#cascadeOrigin(workArea, size), ...size }
    this.#store(id, rect)
    this.#zOrder.push(id)
    return rect
  }

  /** As after relocation and Place, without advancing the cascade or joining this output. */
  preview(win: WmWindow, previous: Size | undefined, work: WindowRect, corner: Point): WindowRect {
    const preferred = previous ?? preferredFor(win, this.titleBarHeightPx)
    const size = this.#initialSize(work, floatingLimits(win, work), preferred)
    return clampPosition({ ...corner, ...size }, work, this.titleBarHeightPx)
  }

  #initialSize(
    workArea: WindowRect,
    constraints: WindowConstraints,
    preferred?: FloatingPreferred,
  ): Size {
    if (this.#rects.size === 0) {
      const size = firstWindowSize(workArea, preferred)
      return clampSizeToConstraints(size.width, size.height, constraints)
    }
    const baseW =
      preferred && preferred.width > 0
        ? preferred.width
        : Math.min(
            LayoutConst.DefaultFloatWidthPx,
            Math.max(MIN_DEFAULT_WIDTH, workArea.width - DEFAULT_MARGIN),
          )
    const baseH =
      preferred && preferred.height > 0
        ? preferred.height
        : Math.min(
            LayoutConst.DefaultFloatHeightPx,
            Math.max(MIN_DEFAULT_HEIGHT, workArea.height - DEFAULT_MARGIN),
          )
    return clampSizeToConstraints(baseW, baseH, constraints)
  }

  /**
   * A new window steps down-right from the topmost one, so it opens beside what the user was
   * looking at; when that step would leave the work area, the cascade restarts near the corner.
   */
  #cascadeOrigin(workArea: WindowRect, size: Size): { readonly x: number; readonly y: number } {
    const step = LayoutConst.CascadeStepPx
    const maxX = Math.max(workArea.x, workArea.x + workArea.width - size.width)
    const maxY = Math.max(workArea.y, workArea.y + workArea.height - size.height)
    const topId = this.#zOrder.at(-1)
    const top = topId === undefined ? undefined : this.getRect(topId)
    if (top && top.x + step <= maxX && top.y + step <= maxY) {
      return { x: top.x + step, y: top.y + step }
    }
    const originOffset = DEFAULT_MARGIN + (this.#cascadeIndex++ % MAX_CASCADE_SLOTS) * step
    return {
      x: Math.min(workArea.x + originOffset, maxX),
      y: Math.min(workArea.y + originOffset, maxY),
    }
  }

  /**
   * Resizes a window in place, clamped like `ensureWindow`, so a frame keeps one size however it
   * is recomputed.
   */
  setSize(id: string, wanted: Size, constraints: WindowConstraints): void {
    const existing = this.#rects.get(id)
    if (!existing) return
    const size = clampSizeToConstraints(wanted.width, wanted.height, constraints)
    if (sameSize(existing.rect, size)) return
    const { x, y } = existing.rect
    this.#store(id, { x, y, ...size }, existing.placedIn)
  }

  setRect(id: string, rect: WindowRect, placedIn?: WindowRect): void {
    this.#store(id, rect, placedIn)
    if (!this.#zOrder.includes(id)) this.#zOrder.push(id)
  }

  setPosition(id: string, x: number, y: number): void {
    const rect = this.getRect(id)
    if (!rect) return
    this.#store(id, { x: Math.round(x), y: Math.round(y), width: rect.width, height: rect.height })
  }

  raise(id: string): void {
    const idx = this.#zOrder.indexOf(id)
    if (idx < 0 || idx === this.#zOrder.length - 1) return
    this.#zOrder.splice(idx, 1)
    this.#zOrder.push(id)
  }

  /** Moves the dragged edges of a window, as `resizedRect` does. */
  resize(
    id: string,
    by: EdgeMove,
    constraints: WindowConstraints,
    workArea: WindowRect,
  ): WindowRect | undefined {
    const rect = this.getRect(id)
    if (!rect) return undefined
    const next = resizedRect(rect, by, constraints, workArea, this.titleBarHeightPx)
    this.#store(id, next, workArea)
    return next
  }

  /** Installs a restored rect, clamped into the work area. */
  placeRestored(
    id: string,
    rect: WindowRect,
    workArea: WindowRect,
    constraints: WindowConstraints,
  ): void {
    const size = clampSizeToConstraints(
      Math.min(rect.width, workArea.width),
      Math.min(rect.height, workArea.height),
      constraints,
    )
    const sized: WindowRect = { x: rect.x, y: rect.y, width: size.width, height: size.height }
    this.setRect(id, clampPosition(sized, workArea, this.titleBarHeightPx), workArea)
  }

  remove(id: string): void {
    if (this.#front?.id === id) this.#front = null
    this.#rects.delete(id)
    const idx = this.#zOrder.indexOf(id)
    if (idx >= 0) this.#zOrder.splice(idx, 1)
    this.#revision++
  }

  #store(id: string, rect: WindowRect, placedIn?: WindowRect): void {
    const prev = this.#rects.get(id)
    if (prev && sameRect(prev.rect, rect)) {
      if (placedIn) this.#rects.set(id, { rect: prev.rect, placedIn })
      return
    }
    this.#rects.set(id, { rect, placedIn })
    this.#revision++
  }
}

interface TitleBarReach {
  readonly maxLeft: number
  readonly minRight: number
  readonly minTop: number
  readonly maxTop: number
}

/** How far a window's edges may go before the user can no longer grab its title bar. */
function titleBarReach(workArea: WindowRect, title: number): TitleBarReach {
  const { x, y, width, height } = workArea
  return {
    maxLeft: x + width - LayoutConst.MinVisibleTitlePx,
    minRight: x + LayoutConst.MinVisibleTitlePx,
    minTop: y,
    maxTop: Math.max(y, y + height - title),
  }
}

/** The edges of a window that a pointer took, and how far it went with them. */
export interface EdgeMove {
  /** The window before that. */
  readonly from: WindowRect
  readonly edge: ResizeEdgeValue
  readonly dx: number
  readonly dy: number
}

/**
 * `rect` with the edges that moved where the pointer has them, and the others where they are: an
 * edge stops at the window's size limits, and where the title bar would leave the user's reach.
 * The size along an axis that no edge moved on is the window's own, which may change meanwhile.
 */
function resizedRect(
  rect: WindowRect,
  { from, edge, dx, dy }: EdgeMove,
  constraints: WindowConstraints,
  workArea: WindowRect,
  titleBarHeightPx: number,
): WindowRect {
  const reach = titleBarReach(workArea, titleHeight(rect, titleBarHeightPx))
  const leftEdge = (edge & ResizeEdge.Left) !== 0
  const topEdge = (edge & ResizeEdge.Top) !== 0
  const right = from.x + from.width
  const bottom = from.y + from.height

  let rawW = rect.width
  if (leftEdge) rawW = right - Math.min(reach.maxLeft, from.x + dx)
  if ((edge & ResizeEdge.Right) !== 0) rawW = Math.max(reach.minRight, right + dx) - rect.x
  let rawH = rect.height
  if (topEdge) rawH = bottom - Math.min(reach.maxTop, Math.max(reach.minTop, from.y + dy))
  if ((edge & ResizeEdge.Bottom) !== 0) rawH = bottom + dy - rect.y
  const { width, height } = clampSizeToConstraints(rawW, rawH, constraints)
  return {
    x: Math.round(leftEdge ? right - width : rect.x),
    y: Math.round(topEdge ? bottom - height : rect.y),
    width,
    height,
  }
}

/** `rect`, moved no further than it takes to keep its title bar within the user's reach. */
function clampPosition(
  rect: WindowRect,
  workArea: WindowRect,
  titleBarHeightPx: number,
): WindowRect {
  const reach = titleBarReach(workArea, titleHeight(rect, titleBarHeightPx))
  const minLeft = reach.minRight - rect.width
  return {
    x: Math.round(Math.min(reach.maxLeft, Math.max(minLeft, rect.x))),
    y: Math.round(Math.min(reach.maxTop, Math.max(reach.minTop, rect.y))),
    width: rect.width,
    height: rect.height,
  }
}

function hasCommittedSize(win: WmWindow): boolean {
  return win.committed.width > 0 && win.committed.height > 0
}

function preferredFor(win: WmWindow, titleBarHeightPx: number): FloatingPreferred | undefined {
  const { width, height } = win.mappedSize
  if (width <= 0 || height <= 0) return undefined
  return { width, height: frameHeight(height, titleBarHeightPx) }
}

/** Local apps can reflow at the desktop's size. Use the same limits for drawing and resizing. */
export function floatingLimits(win: WmWindow, work: WindowRect): WindowConstraints {
  const limits = win.constraints
  if (win.kind !== WindowKind.App) return limits
  return {
    ...limits,
    maxWidth: Math.min(limits.maxWidth || work.width, work.width),
    maxHeight: Math.min(limits.maxHeight || work.height, work.height),
  }
}

/** A frame that takes the whole axis starts at the work area's edge. */
export function fitStart(at: number, size: number, start: number, span: number): number {
  return Math.max(start, Math.min(at, start + span - size))
}

/** Keep an app inside the work area on each axis the user left fully visible. */
function fitApp(
  rect: WindowRect,
  work: WindowRect,
  win: WmWindow,
  placedIn?: WindowRect,
): WindowRect {
  const { x, y, width, height } = rect
  const left = fitStart(x, width, work.x, work.width)
  const top = fitStart(y, height, work.y, work.height)
  if (left === x && top === y && width <= work.width && height <= work.height) return rect
  const freeX = placedIn && fitStart(x, width, placedIn.x, placedIn.width) !== x
  const freeY = placedIn && fitStart(y, height, placedIn.y, placedIn.height) !== y
  return {
    x: freeX ? x : left,
    y: freeY ? y : top,
    ...clampSizeToConstraints(width, height, floatingLimits(win, work)),
  }
}

/**
 * The frame a floating window renders. Terminals take the stored rect (Ghostty refits through a
 * `ResizeObserver`); Wayland frames show the size the client committed, positioned against a
 * resize anchor while one is armed for them.
 */
export function renderedFloatingRect(
  win: WmWindow,
  stored: WindowRect,
  anchor: ResizeAnchor | null,
  titleBarHeightPx: number,
): WindowRect {
  if (win.kind !== WindowKind.Wayland || !hasCommittedSize(win)) return stored
  const size = clampSizeToConstraints(
    win.committed.width,
    frameHeight(win.committed.height, titleBarHeightPx),
    win.constraints,
  )
  const right = anchor?.windowId === win.id ? anchor.right : null
  const bottom = anchor?.windowId === win.id ? anchor.bottom : null
  const x = right === null ? stored.x : right - size.width
  const y = bottom === null ? stored.y : bottom - size.height
  return { x, y, width: size.width, height: size.height }
}

/**
 * Where a floating window is drawn. One that the work area no longer reaches is drawn at its
 * edge, and its stored place is kept for when the area grows back.
 */
export function drawnFloatingRect(
  win: WmWindow,
  state: FloatingLayoutState,
  anchor: ResizeAnchor | null,
  workArea: WindowRect,
): WindowRect {
  const stored = state.ensureWindow(
    win.id,
    workArea,
    win.constraints,
    preferredFor(win, state.titleBarHeightPx),
  )
  const drawn =
    win.kind === WindowKind.App
      ? fitApp(stored, workArea, win, state.placedIn(win.id))
      : renderedFloatingRect(win, stored, anchor, state.titleBarHeightPx)
  return clampPosition(drawn, workArea, state.titleBarHeightPx)
}

/** A step of a window that a command moves or sizes. */
const FLOATING_STEP_PX = 64

const STEP_VECTOR: Readonly<Record<DirectionValue, { readonly x: number; readonly y: number }>> = {
  [Direction.Left]: { x: -FLOATING_STEP_PX, y: 0 },
  [Direction.Right]: { x: FLOATING_STEP_PX, y: 0 },
  [Direction.Up]: { x: 0, y: -FLOATING_STEP_PX },
  [Direction.Down]: { x: 0, y: FLOATING_STEP_PX },
}

/**
 * A floating window a command may move or size: its frame as it is drawn, and as stored, whose
 * size is the one its client was last asked for.
 */
export interface FloatingFrame {
  readonly drawn: WindowRect
  readonly stored: WindowRect
  readonly titleBarHeightPx: number
}

/**
 * The stored frame with its corner at (`x`, `y`), or as near as its title bar stays within reach.
 * `null` when it is drawn there already.
 */
export function placedFrame(
  { drawn, stored, titleBarHeightPx }: FloatingFrame,
  x: number,
  y: number,
  workArea: WindowRect,
): WindowRect | null {
  const placed = clampPosition({ ...drawn, x, y }, workArea, titleBarHeightPx)
  if (sameRect(placed, drawn)) return null
  return { ...stored, x: placed.x, y: placed.y }
}

/** The stored frame one step that way, or `null` when the title bar would go out of reach. */
export function steppedFrame(
  frame: FloatingFrame,
  direction: DirectionValue,
  workArea: WindowRect,
): WindowRect | null {
  const by = STEP_VECTOR[direction]
  return placedFrame(frame, frame.drawn.x + by.x, frame.drawn.y + by.y, workArea)
}

export function snappedFrame(
  region: RegionValue,
  workArea: WindowRect,
  constraints: WindowConstraints,
  titleBarHeightPx: number,
): WindowRect {
  return clampPosition(regionRect(region, workArea, constraints), workArea, titleBarHeightPx)
}

/** The pointer picks a region. Away from the edges the grip determines the new position. */
export function floatingDrop(
  { id, rect, constraints, titleBarHeightPx }: WindowView,
  pointer: Point,
  corner: Point,
  workArea: WindowRect,
): Drop {
  const region = regionAt(workArea, pointer)
  if (region) {
    const to = { kind: DestinationKind.Region, region }
    const hint = snappedFrame(region, workArea, constraints, titleBarHeightPx)
    return { command: { kind: WmCommandKind.Place, id, to }, hint }
  }
  const { x, y } = clampPosition({ ...rect, x: corner.x, y: corner.y }, workArea, titleBarHeightPx)
  const to = { kind: DestinationKind.Position, x, y }
  return { command: { kind: WmCommandKind.Place, id, to }, hint: null }
}

/** `step`, or as much of it as leaves an edge at `at` within the work area, which ends at `end`. */
function stepWithin(step: number, at: number, end: number): number {
  return Math.min(step, Math.max(0, end - at))
}

/**
 * The stored frame with its right or bottom edge one step further out (`delta` 1) or in. `null`
 * at the window's own limits, or when the edge would leave the work area.
 */
export function sizedFrame(
  { drawn, stored, titleBarHeightPx }: FloatingFrame,
  axis: SplitAxisValue,
  delta: -1 | 1,
  win: WmWindow,
  workArea: WindowRect,
): WindowRect | null {
  const { x, y } = drawn
  const { width, height } = win.kind === WindowKind.App ? drawn : stored
  const from = { x, y, width, height }
  const constraints = floatingLimits(win, workArea)
  const step = delta * FLOATING_STEP_PX
  const wide = axis === SplitAxis.Horizontal
  const dx = wide ? stepWithin(step, x + width, workArea.x + workArea.width) : 0
  const dy = wide ? 0 : stepWithin(step, y + height, workArea.y + workArea.height)
  const edge = wide ? ResizeEdge.Right : ResizeEdge.Bottom
  const next = resizedRect(from, { from, edge, dx, dy }, constraints, workArea, titleBarHeightPx)
  return sameSize(next, from) ? null : next
}

/** A filled window covers the work area at its place in the stack; others are drawn at their rect. */
function floatingPlacement(
  win: WmWindow,
  state: FloatingLayoutState,
  input: OutputPolicyInput,
  zIndex: number,
): Placement {
  const fill = requestedFill(win)
  if (fill !== WindowFill.None) return fillPlacement(fill, input.work, zIndex)
  return {
    rect: drawnFloatingRect(win, state, input.anchor, input.work),
    zIndex,
    visible: true,
    borderless: false,
    requestedFrame: state.getRect(win.id)!,
    baseStates: [],
    fill,
  }
}

/** Every window has a rect, starting at the size its client mapped with, within its limits. */
function syncFloatingRects(input: OutputPolicyInput, state: FloatingLayoutState): void {
  for (const win of input.windows) {
    const rect = state.ensureWindow(
      win.id,
      input.work,
      win.constraints,
      preferredFor(win, state.titleBarHeightPx),
    )
    state.setSize(win.id, rect, win.constraints)
  }
}

export function solveFloating(input: OutputPolicyInput, state: FloatingLayoutState): PolicyResult {
  syncFloatingRects(input, state)
  // Every window raises on focus, however it got focus or whatever opened since.
  if (input.frontId !== null) state.raise(input.frontId)
  const byId = new Map(input.windows.map((w) => [w.id, w]))
  const placements = new Map<string, Placement>()
  const zOrder = state.getZOrder()
  for (let i = 0; i < zOrder.length; i++) {
    const win = byId.get(zOrder[i]!)
    if (!win) continue
    const rank = win.id === input.frontId ? state.frontRank(win.id, i + 1) : i + 1
    placements.set(win.id, floatingPlacement(win, state, input, rank))
  }
  return {
    placements,
    presentation: Presentation.Windows,
    appRect: null,
    activeId: input.frontId,
    scrollLeft: null,
    stripWidth: null,
  }
}
