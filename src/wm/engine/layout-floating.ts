import {
  ResizeEdge,
  WindowKind,
  type ResizeEdgeValue,
  type WindowConstraints,
  type WindowRect,
} from '../contract'
import { clampSizeToConstraints, LayoutConst, sameRect, type Size } from './geometry'
import { contentSize, fillPlacement, requestedFill } from './layout-fill'
import {
  Presentation,
  WindowFill,
  type OutputPolicyInput,
  type Placement,
  type PolicyResult,
  type ResizeAnchor,
  type WmWindow,
} from './model'

export interface FloatingPreferred {
  readonly width: number
  readonly height: number
}

export interface FloatingWindowJson {
  readonly id: string
  readonly rect: WindowRect
  readonly userSized: boolean
}

/** JSON form of the floating policy state; `windows` is bottom-to-top. */
export interface FloatingStateJson {
  readonly cascade: number
  readonly windows: readonly FloatingWindowJson[]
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

function isFiniteRect(value: WindowRect): boolean {
  return (
    Number.isFinite(value.x) &&
    Number.isFinite(value.y) &&
    Number.isFinite(value.width) &&
    Number.isFinite(value.height) &&
    value.width > 0 &&
    value.height > 0
  )
}

export class FloatingLayoutState {
  readonly #rects = new Map<string, WindowRect>()
  readonly #zOrder: string[] = []
  readonly #userSized = new Set<string>()
  #cascadeIndex = 0
  #revision = 0

  /** Bumps whenever a stored rect or user-sized mark changes (z-order is not persisted). */
  get revision(): number {
    return this.#revision
  }

  getRect(id: string): WindowRect | undefined {
    return this.#rects.get(id)
  }

  getZOrder(): readonly string[] {
    return this.#zOrder
  }

  /** The user or a restored session chose the window's size, so it stops following its client. */
  isUserSized(id: string): boolean {
    return this.#userSized.has(id)
  }

  markUserSized(id: string): void {
    if (this.#userSized.has(id)) return
    this.#userSized.add(id)
    this.#revision++
  }

  ensureWindow(
    id: string,
    workArea: WindowRect,
    constraints: WindowConstraints,
    preferred?: FloatingPreferred,
  ): WindowRect {
    const existing = this.#rects.get(id)
    if (existing) return existing
    if (this.#rects.size === 0) {
      const size = firstWindowSize(workArea, preferred)
      const rect = centeredRect(
        workArea,
        clampSizeToConstraints(size.width, size.height, constraints),
      )
      this.#store(id, rect)
      this.#zOrder.push(id)
      return rect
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
    const desired = clampSizeToConstraints(baseW, baseH, constraints)
    const rect: WindowRect = { ...this.#cascadeOrigin(workArea, desired), ...desired }
    this.#store(id, rect)
    this.#zOrder.push(id)
    return rect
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
    const top = topId === undefined ? undefined : this.#rects.get(topId)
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
    this.#store(id, { x: existing.x, y: existing.y, width: size.width, height: size.height })
  }

  setRect(id: string, rect: WindowRect): void {
    this.#store(id, rect)
    if (!this.#zOrder.includes(id)) this.#zOrder.push(id)
  }

  setPosition(id: string, x: number, y: number): void {
    const rect = this.#rects.get(id)
    if (!rect) return
    this.#store(id, { x: Math.round(x), y: Math.round(y), width: rect.width, height: rect.height })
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
    const next = clampPosition(rect, rect.x + dx, rect.y + dy, workArea)
    this.#store(id, next)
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
    this.#store(id, next)
    return next
  }

  /** Installs a restored rect, clamped into the work area, and keeps its size. */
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
    this.setRect(id, clampPosition(sized, rect.x, rect.y, workArea))
    this.markUserSized(id)
  }

  remove(id: string): void {
    this.#rects.delete(id)
    this.#userSized.delete(id)
    const idx = this.#zOrder.indexOf(id)
    if (idx >= 0) this.#zOrder.splice(idx, 1)
    this.#revision++
  }

  toJSON(): FloatingStateJson {
    return {
      cascade: this.#cascadeIndex,
      windows: Array.from(this.#zOrder, (id) => ({
        id,
        rect: this.#rects.get(id)!,
        userSized: this.#userSized.has(id),
      })),
    }
  }

  static fromJSON(json: FloatingStateJson): FloatingLayoutState {
    const state = new FloatingLayoutState()
    state.#cascadeIndex = Number.isInteger(json.cascade) && json.cascade >= 0 ? json.cascade : 0
    for (const entry of json.windows) {
      if (state.#rects.has(entry.id) || !isFiniteRect(entry.rect)) continue
      state.setRect(entry.id, entry.rect)
      if (entry.userSized) state.#userSized.add(entry.id)
    }
    return state
  }

  #store(id: string, rect: WindowRect): void {
    const prev = this.#rects.get(id)
    if (prev && sameRect(prev, rect)) return
    this.#rects.set(id, rect)
    this.#revision++
  }
}

/** Moves `rect` to (`x`, `y`), or as near as keeps its title bar within the user's reach. */
function clampPosition(rect: WindowRect, x: number, y: number, workArea: WindowRect): WindowRect {
  const minX = workArea.x - rect.width + LayoutConst.MinVisibleTitlePx
  const maxX = workArea.x + workArea.width - LayoutConst.MinVisibleTitlePx
  const minY = workArea.y
  const maxY = Math.max(minY, workArea.y + workArea.height - LayoutConst.TitleBarHeightPx)
  return {
    x: Math.round(Math.min(maxX, Math.max(minX, x))),
    y: Math.round(Math.min(maxY, Math.max(minY, y))),
    width: rect.width,
    height: rect.height,
  }
}

function hasCommittedSize(win: WmWindow): boolean {
  return win.committed.width > 0 && win.committed.height > 0
}

function preferredFor(win: WmWindow): FloatingPreferred | undefined {
  const { width, height } = win.natural
  if (width <= 0 || height <= 0) return undefined
  return { width, height: height + LayoutConst.TitleBarHeightPx }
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
): WindowRect {
  if (win.kind !== WindowKind.Wayland || !hasCommittedSize(win)) return stored
  const size = clampSizeToConstraints(
    win.committed.width,
    win.committed.height + LayoutConst.TitleBarHeightPx,
    win.constraints,
  )
  const right = anchor?.windowId === win.id ? anchor.right : null
  const bottom = anchor?.windowId === win.id ? anchor.bottom : null
  const x = right === null ? stored.x : right - size.width
  const y = bottom === null ? stored.y : bottom - size.height
  return { x, y, width: size.width, height: size.height }
}

/**
 * A filled window covers the work area at its place in the stack; others are drawn at their rect.
 * One that the work area no longer reaches is drawn at its edge, and its stored place is kept for
 * when the area grows back.
 */
function floatingPlacement(
  win: WmWindow,
  state: FloatingLayoutState,
  input: OutputPolicyInput,
  zIndex: number,
): Placement {
  const fill = requestedFill(win)
  if (fill !== WindowFill.None) return fillPlacement(fill, input.work, zIndex)
  const stored = state.getRect(win.id)!
  const rendered = renderedFloatingRect(win, stored, input.anchor)
  return {
    rect: clampPosition(rendered, rendered.x, rendered.y, input.work),
    zIndex,
    visible: true,
    borderless: false,
    configure: contentSize(stored, false),
    baseStates: [],
    fill,
  }
}

/** Every window has a rect of the size the user gave it or its client chose, within its limits. */
function syncFloatingRects(input: OutputPolicyInput, state: FloatingLayoutState): void {
  for (const win of input.windows) {
    const preferred = preferredFor(win)
    const rect = state.ensureWindow(win.id, input.work, win.constraints, preferred)
    const size = state.isUserSized(win.id) || !preferred ? rect : preferred
    state.setSize(win.id, size, win.constraints)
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
    placements.set(win.id, floatingPlacement(win, state, input, i + 1))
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
