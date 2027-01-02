import type { WmFrame } from '../engine/frame'
import { columnAtScroll, type ScrollableOutput } from '../engine/layout-scrolling'
import { columnWheel } from '../sensors/column-wheel'
import { PointerDomEvent, type SensorTimers } from '../sensors/pointer'
import type { PartHit } from '../sensors/parts'

const ScrollEvent = { Move: 'scroll', End: 'scrollend' } as const
const LayerScroll = { Free: 'free', Pinned: 'pinned' } as const
const Motion = { Jump: 'instant', Slide: 'smooth' } as const
/** Wheel events include the device's coast, but have no final event. */
const QUIET_MS = 120
/** Chromium stops a slide without any event when a scroll asks for the place where it already is. */
const STALL_MS = 500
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

const PanKind = { Wheel: 'wheel', Native: 'native', AwaitingPan: 'awaiting-pan' } as const
const NATIVE_PAN = { kind: PanKind.Native } as const

interface WheelPan {
  readonly kind: typeof PanKind.Wheel
  /** Where the gesture has drawn the strip, including fractions of a CSS pixel. */
  drawn: number
  /** The same travel from the last destination, even if it was still coming into view. */
  intended: number
}

type Pan =
  | WheelPan
  | typeof NATIVE_PAN
  | { readonly kind: typeof PanKind.AwaitingPan; readonly left: number }

/** A scroll that the browser animates to `target`. It is over at the target or once anyone else scrolls. */
interface Slide {
  readonly target: number
  /** The strip stays between here and the target, and comes closer as the slide does. */
  edge: number
  left: number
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
  #slide: Slide | null = null
  #pan: Pan | null = null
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
    layer.dataset.wmScroll = LayerScroll.Pinned
    layer.addEventListener(ScrollEvent.Move, () => this.#moved(), { signal })
    layer.addEventListener(ScrollEvent.End, () => this.#ended(), { signal })
    signal.addEventListener('abort', () => this.listen(null), { once: true })
  }

  /**
   * Native pans and wheel strokes must agree even when hidden windows extend the scroll range.
   * Returns whether the strip has to go to its column: a gesture was cut off, or the strip was
   * scrolled away while nobody listened.
   */
  listen(output: ScrollableOutput | null): boolean {
    const previous = this.#output
    this.#output = output
    if (previous && !output) {
      this.#layer.dataset.wmScroll = LayerScroll.Pinned
      this.#root.removeEventListener(PointerDomEvent.Wheel, this.#wheel, true)
      return this.#cancel()
    }
    if (!previous && output) {
      this.#layer.dataset.wmScroll = LayerScroll.Free
      this.#root.addEventListener(PointerDomEvent.Wheel, this.#wheel, {
        capture: true,
        passive: false,
      })
      return !this.#near(output.scrollLeft)
    }
    return false
  }

  get atRest(): number {
    return this.#slide?.target ?? this.#layer.scrollLeft
  }

  get gesturing(): boolean {
    return this.#pan !== null
  }

  /** A press can catch a moving title. Stop at the grip until release or pickup. */
  hold(): boolean {
    if (!this.#slide || !this.#output) return this.#cancel()
    this.go(this.#layer.scrollLeft, true)
    return true
  }

  /** The browser can take the press for a vertical pan inside the client. Only a strip
   * scroll should replace the destination that the press interrupted. */
  release(left: number, panned: boolean): void {
    if (!panned) return this.go(left)
    if (!this.#output) return
    this.#pan = { kind: PanKind.AwaitingPan, left: this.#layer.scrollLeft }
    this.#defer()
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
    const at = this.#layer.scrollLeft
    // Firefox carries a slide on towards its old target for a moment before it turns.
    const old = this.#slide?.target ?? at
    const edge = at < left ? Math.min(at, old) : Math.max(at, old)
    this.#slide = Math.abs(at - left) < 1 ? null : { target: left, edge, left: at }
    if (this.#slide && behavior === Motion.Slide) this.#watch(this.#slide, STALL_MS)
  }

  /** Whether `slide` can have brought the strip to `left`. Anywhere else, someone else scrolled. */
  #follows(slide: Slide, left: number): boolean {
    const { target, edge } = slide
    const rest = Math.abs(left - target)
    // On the way, or within a pixel of either end of it.
    if (rest + Math.abs(left - edge) >= Math.abs(edge - target) + 2) return false
    if (rest < Math.abs(slide.left - target)) slide.edge = left
    slide.left = left
    return true
  }

  /** The scroll events of a slide leave this timer alone. It looks whether there were any. */
  #watch(slide: Slide, ms: number): void {
    const { left } = slide
    this.#wait(() => {
      if (slide !== this.#slide || slide.left === left) return this.#settle()
      this.#watch(slide, STALL_MS)
    }, ms)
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
    if (this.#pan?.kind !== PanKind.Wheel) {
      this.#pan = {
        kind: PanKind.Wheel,
        drawn: this.#layer.scrollLeft,
        intended: output.scrollLeft,
      }
    }
    const pan = this.#pan
    pan.drawn = within(pan.drawn + delta, max)
    pan.intended = within(pan.intended + delta, max)
    this.#slide = null
    this.#layer.scrollTo({ left: pan.drawn, behavior: Motion.Jump })
    this.#defer()
  }

  #moved(ended = false): void {
    const pan = this.#pan
    if (pan?.kind === PanKind.Wheel) return
    if (pan?.kind === PanKind.AwaitingPan && this.#near(pan.left)) return
    const slide = this.#slide
    const { scrollLeft } = this.#layer
    if (slide && this.#follows(slide, scrollLeft)) {
      if (Math.abs(scrollLeft - slide.target) < 1) this.#arrive()
      return
    }
    // WebKit can end a scroll before it reports it, and then it doesn't end it again.
    const mayHaveEnded =
      ended || slide !== null || (pan?.kind === PanKind.Native && this.#timer !== null)
    this.#slide = null
    const output = this.#output
    if (!output || !this.#current(output)) return
    this.#cancel()
    if (this.#near(output.scrollLeft)) return
    this.#pan = NATIVE_PAN
    // A touch can pause with the finger still down. Prefer the browser's actual release.
    if (mayHaveEnded || !('onscrollend' in this.#layer)) this.#defer()
  }

  #ended(): void {
    // Only an actual native pan can finish here. An instant wheel write or a
    // slide stopped by a press can still have a trailing scrollend.
    if (this.#pan && this.#pan.kind !== PanKind.Native) return
    const slide = this.#slide
    if (slide && !this.#output) {
      this.#arrive()
      return this.#actions.layoutApplied()
    }
    // An old scrollend can overtake a new keyboard scroll. Let the new target finish.
    if (slide && this.#follows(slide, this.#layer.scrollLeft)) return this.#watch(slide, QUIET_MS)
    if (this.#pan && this.#timer === null) return this.#settle()
    this.#moved(true)
  }

  #arrive(): void {
    this.#cancel()
    this.#slide = null
  }

  #defer(): void {
    this.#wait(() => this.#settle(), QUIET_MS)
  }

  #wait(done: () => void, ms: number): void {
    if (this.#timer !== null) this.#clock.clearTimer(this.#timer)
    this.#timer = this.#clock.setTimer(done, ms)
  }

  #settle(): void {
    const pan = this.#pan
    this.#cancel()
    const output = this.#output
    if (!output) return
    const target = output.scrollLeft
    if (!pan && this.#near(target)) return this.#arrive()
    const frame = this.#current(output)
    if (!frame) return this.go(target, true)
    if (pan && pan.kind !== PanKind.AwaitingPan) {
      const left = pan.kind === PanKind.Wheel ? pan.intended : this.#layer.scrollLeft
      const advance = pan.kind === PanKind.Wheel && Math.abs(left - target) >= STROKE_PX
      const id = columnAtScroll(output, frame.windows, left, advance)
      if (id !== output.activeId && this.#actions.focus(id)) return
    }
    if (this.#near(target)) return
    this.go(target, this.#slide !== null)
    this.#actions.layoutApplied()
  }
}
