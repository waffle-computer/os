import { ResizeEdge, WindowKind, type ResizeEdgeValue, type WindowRect } from '../contract'
import type { BeginResizeCommand } from './commands'
import { computeWorkArea, type Size } from './geometry'
import { frameHeight, requestedFill } from './layout-fill'
import {
  drawnFloatingRect,
  floatingLimits,
  renderedFloatingRect,
  type EdgeMove,
} from './layout-floating'
import { WindowFill, type ResizeAnchor, type WmWindow } from './model'
import type { OutputState } from './outputs'
import type { WmState } from './state'

/** The edge of a floating window that follows the pointer. */
interface HeldEdge extends EdgeMove {
  readonly press: BeginResizeCommand
}

/**
 * The floating window whose edge follows the pointer, and the edge across from it, which holds
 * still until the window's client has caught up.
 */
export class FloatingResize {
  readonly #state: WmState
  #held: HeldEdge | null = null
  #anchor: ResizeAnchor | null = null

  constructor(state: WmState) {
    this.#state = state
  }

  /** The window that is being resized. */
  get windowId(): string | null {
    return this.#held?.press.id ?? null
  }

  owns(press: BeginResizeCommand): boolean {
    return this.#held?.press === press
  }

  /** A dragged edge controls one dimension. At a corner the client controls neither. */
  clientFrameSize(id: string, stored: Size, committed: Size): Size | null {
    const edge = this.#held?.press.id === id ? this.#held.edge : ResizeEdge.None
    const wide = (edge & (ResizeEdge.Left | ResizeEdge.Right)) !== ResizeEdge.None
    const tall = (edge & (ResizeEdge.Top | ResizeEdge.Bottom)) !== ResizeEdge.None
    if (wide && tall) return null
    return {
      width: wide ? stored.width : committed.width,
      height: tall ? stored.height : frameHeight(committed.height, this.#state.titleBarHeightPx),
    }
  }

  get anchor(): ResizeAnchor | null {
    return this.#anchor
  }

  /** Where `win` floats on `output` as it is drawn. */
  drawnRect(
    win: WmWindow,
    output: OutputState,
    work = computeWorkArea(output.viewport),
  ): WindowRect {
    return drawnFloatingRect(win, output.floating, this.#anchor, work)
  }

  /** The pointer takes `edge` of window `id`, as that is drawn. A filled one has no edge to take. */
  begin(press: BeginResizeCommand): boolean {
    const { id, edge } = press
    const win = this.#state.windows.get(id)
    const output = win ? this.#state.floatingDesktop(win) : null
    if (!win || !output || edge === ResizeEdge.None) return false
    if (requestedFill(win) !== WindowFill.None) return false
    this.bake()
    const work = computeWorkArea(output.viewport)
    const drawn = this.drawnRect(win, output, work)
    this.#held = { press, edge, from: drawn, dx: 0, dy: 0 }
    output.floating.setRect(id, drawn, work)
    this.#arm(win, edge, drawn)
    return true
  }

  /** The pointer moved by (`dx`, `dy`). */
  move(dx: number, dy: number): boolean {
    const held = this.#held
    if (!held || (dx === 0 && dy === 0)) return false
    const win = this.#state.windows.get(held.press.id)!
    const output = this.#state.outputOf(win)
    const work = computeWorkArea(output.viewport)
    // Count from the press so rounding and size limits never discard pointer travel.
    this.#held = { ...held, dx: held.dx + dx, dy: held.dy + dy }
    output.floating.resize(win.id, this.#held, floatingLimits(win, work), work)
    return true
  }

  /** The pointer is up. The anchor stays until the client has caught up with it. */
  end(): boolean {
    if (!this.#held) return false
    this.#held = null
    const anchor = this.#anchor
    if (!anchor) return true
    const win = this.#state.windows.get(anchor.windowId)
    const stored = win ? this.#state.outputOf(win).floating.getRect(win.id) : undefined
    const rendered =
      win && stored
        ? renderedFloatingRect(win, stored, anchor, this.#state.titleBarHeightPx)
        : undefined
    const caughtUp =
      rendered !== undefined &&
      rendered.width === stored?.width &&
      rendered.height === stored.height
    if (caughtUp) this.bake()
    else this.#anchor = { ...anchor, ended: true }
    return true
  }

  /** The pointer lets go of window `id`, or of whichever it has. Its anchor stays. */
  drop(id: string | null = this.windowId): void {
    if (this.#held?.press.id === id) this.#held = null
  }

  /** Window `id` stops following the pointer, and an edge it was resized from. */
  letGo(id: string): void {
    this.drop(id)
    if (this.#anchor?.windowId === id) this.#anchor = null
  }

  /** The client of window `id` answered the last configure; returns whether that ends its resize. */
  answered(id: string): boolean {
    if (this.#anchor?.windowId !== id || !this.#anchor.ended) return false
    this.bake()
    return true
  }

  /** Writes the anchored position back to the stored rect and drops the anchor. */
  bake(): void {
    const anchor = this.#anchor
    if (!anchor) return
    this.#anchor = null
    const win = this.#state.windows.get(anchor.windowId)
    const output = win ? this.#state.outputOf(win) : undefined
    const stored = output?.floating.getRect(anchor.windowId)
    if (!win || !output || !stored) return
    const rendered = renderedFloatingRect(win, stored, anchor, this.#state.titleBarHeightPx)
    output.floating.setPosition(win.id, rendered.x, rendered.y)
  }

  #arm(win: WmWindow, edge: ResizeEdgeValue, drawn: WindowRect): void {
    if (win.kind !== WindowKind.Wayland) return
    const right = (edge & ResizeEdge.Left) === 0 ? null : drawn.x + drawn.width
    const bottom = (edge & ResizeEdge.Top) === 0 ? null : drawn.y + drawn.height
    if (right === null && bottom === null) return
    this.#anchor = { windowId: win.id, right, bottom, ended: false }
  }
}
