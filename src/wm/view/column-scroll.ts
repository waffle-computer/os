import type { WmFrame } from '../engine/frame'
import { columnAtScroll, type ScrollableOutput } from '../engine/layout-scrolling'
import { columnWheel } from '../sensors/column-wheel'
import { PointerDomEvent, type SensorTimers } from '../sensors/pointer'
import type { PartHit } from '../sensors/parts'

const ScrollEvent = { Move: 'scroll', End: 'scrollend' } as const
const Motion = { Jump: 'instant', Slide: 'smooth' } as const
/** Wheel events include the device's coast, but have no final event. */
const QUIET_MS = 120
/** A wheel notch can be much shorter than half a column. Ignore small corrections. */
const STROKE_PX = 40

interface StripActions {
  /** Only a presented, unoccupied strip can take a gesture. */
  current(): WmFrame | null
  hit(target: EventTarget | null): PartHit | null
  /** A column can lose its mount before the engine removes its window. */
  focus(id: string): boolean
  animated(): boolean
  layoutApplied(): void
}

interface WheelPan {
  /** Where the gesture has drawn the strip, including fractions of a CSS pixel. */
  drawn: number
  /** The same travel from the last destination, even if it was still coming into view. */
  intended: number
}

function within(left: number, max: number): number {
  return Math.max(0, Math.min(left, max))
}

/** One native scroller for focus, wheel gestures and touch pans. WindowDrag takes it over on lift. */
export class ColumnScroll {
  readonly #root: HTMLElement
  readonly #layer: HTMLElement
  readonly #actions: StripActions
  readonly #clock: SensorTimers
  #output: ScrollableOutput | null = null
  #target: number | null = null
  #pan: WheelPan | null = null
  #timer: number | null = null

  constructor(
    root: HTMLElement,
    layer: HTMLElement,
    actions: StripActions,
    clock: SensorTimers,
    signal: AbortSignal,
  ) {
    this.#root = root
    this.#layer = layer
    this.#actions = actions
    this.#clock = clock
    layer.addEventListener(ScrollEvent.Move, () => this.#moved(), { signal })
    layer.addEventListener(ScrollEvent.End, () => this.#ended(), { signal })
    signal.addEventListener('abort', () => this.listen(null), { once: true })
  }

  /** Only a free, scrollable desktop needs a non-passive wheel listener. */
  listen(output: ScrollableOutput | null): boolean {
    const previous = this.#output
    this.#output = output
    if (previous && !output) {
      this.#root.removeEventListener(PointerDomEvent.Wheel, this.#wheel, true)
      return this.#cancel()
    }
    if (!previous && output) {
      this.#root.addEventListener(PointerDomEvent.Wheel, this.#wheel, {
        capture: true,
        passive: false,
      })
    }
    return false
  }

  get atRest(): number {
    return this.#target ?? this.#layer.scrollLeft
  }

  get gesturing(): boolean {
    return this.#timer !== null && this.#target === null
  }

  /** A press can catch a moving title. Stop at the grip until release or pickup. */
  hold(): boolean {
    if (this.#target === null || !this.#output) return this.#cancel()
    this.go(this.#layer.scrollLeft, true)
    return true
  }

  /** The browser can take the press for a vertical pan inside the client. Only a strip
   * scroll should replace the destination that the press interrupted. */
  release(left: number, panned: boolean): void {
    if (!panned) return this.go(left)
    if (this.#output) this.#defer(true)
  }

  /** Returns whether a gesture left the strip between columns. */
  #cancel(): boolean {
    const pending = this.gesturing
    if (this.#timer !== null) this.#clock.clearTimer(this.#timer)
    this.#timer = null
    this.#pan = null
    return pending
  }

  go(left: number, jump = false): void {
    this.#cancel()
    const behavior = jump || !this.#actions.animated() ? Motion.Jump : Motion.Slide
    this.#layer.scrollTo({ left, behavior })
    this.#target = this.#near(left) ? null : left
  }

  #near(left: number): boolean {
    return Math.abs(this.#layer.scrollLeft - left) < 1
  }

  #current(output: ScrollableOutput): WmFrame | null {
    const frame = this.#actions.current()
    if (!frame || frame.layers.length || frame.outputs.get(output.id) !== output) return null
    if (this.#layer.ownerDocument.pointerLockElement) return null
    return frame
  }

  readonly #wheel = (event: WheelEvent): void => {
    const output = this.#output
    if (!output || !this.#current(output)) return
    const hit = this.#actions.hit(event.target)
    if (!hit && event.target !== this.#root && event.target !== this.#layer) return
    const delta = columnWheel(event, hit?.part ?? null, output.viewport.width)
    if (!delta) return
    event.preventDefault()
    event.stopPropagation()
    const max = output.stripWidth - output.viewport.width
    const pan = (this.#pan ??= { drawn: this.#layer.scrollLeft, intended: output.scrollLeft })
    pan.drawn = within(pan.drawn + delta, max)
    pan.intended = within(pan.intended + delta, max)
    this.#target = null
    this.#layer.scrollTo({ left: pan.drawn, behavior: Motion.Jump })
    this.#defer()
  }

  #moved(): void {
    if (this.#pan) return
    this.#cancel()
    if (this.#target !== null) {
      // The browser is still carrying a focus change. A slow frame is not a release.
      if (this.#near(this.#target)) this.#target = null
      return
    }
    const output = this.#output
    if (!output || this.#near(output.scrollLeft) || !this.#current(output)) return
    // A touch can pause with the finger still down. Prefer the browser's actual release.
    if (!('onscrollend' in this.#layer)) this.#defer()
  }

  #ended(): void {
    // Each instant write can have its own scrollend. None ends a wheel gesture.
    if (this.#pan) return
    if (this.#target === null) return this.#settle()
    // An old scrollend can overtake a new keyboard scroll. Let the new target finish.
    if (this.#output) return this.#defer()
    this.#target = null
    this.#actions.layoutApplied()
  }

  #defer(keepFocus = false): void {
    if (this.#timer !== null) this.#clock.clearTimer(this.#timer)
    this.#timer = this.#clock.setTimer(() => this.#settle(keepFocus), QUIET_MS)
  }

  #settle(keepFocus = false): void {
    const pan = this.#pan
    const pending = this.#cancel()
    const output = this.#output
    if (!output) return
    const target = output.scrollLeft
    if (!pan && this.#near(target)) return
    const frame = this.#current(output)
    if (!frame) {
      if (pending) this.go(target, true)
      return
    }
    const left = pan?.intended ?? this.#layer.scrollLeft
    const advance = pan !== null && Math.abs(left - target) >= STROKE_PX
    if (!keepFocus && this.#target === null) {
      const id = columnAtScroll(output, frame.windows, left, advance)
      if (id !== output.activeId && this.#actions.focus(id)) return
    }
    if (this.#near(target)) return
    this.go(target, this.#target !== null)
    this.#actions.layoutApplied()
  }
}
