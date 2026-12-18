import { ResizeEdge, WindowKind, type ResizeEdgeValue, type WindowRect } from '../contract'
import { computeWorkArea } from './geometry'
import { drawnFloatingRect, renderedFloatingRect } from './layout-floating'
import {
  InteractionKind,
  type Interaction,
  type InteractionKindValue,
  type ResizeAnchor,
  type WmWindow,
} from './model'
import type { OutputState } from './outputs'
import type { WmState } from './state'

/** Maximized and fullscreen windows fill the work area; a resize needs an edge to follow. */
function canInteract(win: WmWindow, kind: InteractionKindValue, edge: ResizeEdgeValue): boolean {
  if (win.requested.maximized || win.requested.fullscreen) return false
  return kind !== InteractionKind.Resize || edge !== ResizeEdge.None
}

/**
 * The floating window that follows the pointer, and the edge a resize holds still until the
 * window's client has caught up with it.
 */
export class FloatingInteraction {
  readonly #state: WmState
  #current: Interaction | null = null
  #anchor: ResizeAnchor | null = null

  constructor(state: WmState) {
    this.#state = state
  }

  get current(): Interaction | null {
    return this.#current
  }

  get anchor(): ResizeAnchor | null {
    return this.#anchor
  }

  resizing(id: string): boolean {
    return this.#current?.kind === InteractionKind.Resize && this.#current.windowId === id
  }

  /** Where `win` floats on `output` as it is drawn. */
  drawnRect(win: WmWindow, output: OutputState): WindowRect {
    const work = computeWorkArea(output.viewport)
    return drawnFloatingRect(win, output.floating, this.#anchor, work)
  }

  begin(id: string, kind: InteractionKindValue, edge: ResizeEdgeValue): boolean {
    const win = this.#state.windows.get(id)
    const output = win ? this.#state.floatingDesktop(win) : null
    if (!win || !output || !canInteract(win, kind, edge)) return false
    this.bake()
    const drawn = this.drawnRect(win, output)
    this.#current = { kind, windowId: id, edge }
    // The pointer takes the window as it is drawn. A move takes only the place, so a client that
    // has yet to answer its floating size still gets it.
    if (kind !== InteractionKind.Resize) {
      output.floating.setPosition(id, drawn.x, drawn.y)
      return true
    }
    output.floating.setRect(id, drawn)
    this.#arm(win, edge, drawn)
    return true
  }

  /** The pointer moved by (`dx`, `dy`). */
  move(dx: number, dy: number): boolean {
    const current = this.#current
    if (!current || (dx === 0 && dy === 0)) return false
    const win = this.#state.windows.get(current.windowId)!
    const output = this.#state.outputOf(win)
    const work = computeWorkArea(output.viewport)
    if (current.kind === InteractionKind.Move) {
      output.floating.move(win.id, dx, dy, this.drawnRect(win, output), work)
      return true
    }
    output.floating.resize(win.id, current.edge, dx, dy, win.constraints, work)
    return true
  }

  /** The pointer is up. The anchor stays until the client has caught up with it. */
  end(): boolean {
    if (!this.#current) return false
    this.#current = null
    const anchor = this.#anchor
    if (!anchor) return true
    const win = this.#state.windows.get(anchor.windowId)
    const stored = win ? this.#state.outputOf(win).floating.getRect(win.id) : undefined
    const rendered = win && stored ? renderedFloatingRect(win, stored, anchor) : undefined
    const caughtUp =
      rendered !== undefined &&
      rendered.width === stored?.width &&
      rendered.height === stored.height
    if (caughtUp) this.bake()
    else this.#anchor = { ...anchor, ended: true }
    return true
  }

  /** The pointer lets go of a window: `id`, or whichever it has. Its edge stays held. */
  drop(id: string | null = null): void {
    if (id === null || this.#current?.windowId === id) this.#current = null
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
    const rendered = renderedFloatingRect(win, stored, anchor)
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
