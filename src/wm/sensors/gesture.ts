import { axisIntent, SwipeTracker, type GestureAxisValue, type SwipeRelease } from './swipe'

export const GestureEndKind = {
  /** A drag was released. */
  Release: 'release',
  /** The press lifted before it became a drag. */
  Tap: 'tap',
  /** The press or drag was abandoned: pointer cancel, a hidden page, the owner. */
  Cancel: 'cancel',
} as const

export type GestureEnd =
  | { readonly kind: typeof GestureEndKind.Release; readonly release: SwipeRelease }
  | { readonly kind: typeof GestureEndKind.Tap | typeof GestureEndKind.Cancel }

/** What a press on one surface reports; all distances are from the press. */
export interface GestureHandler {
  /** A primary press landed on the surface; `false` leaves it to others. */
  press(event: PointerEvent): boolean
  /** The press moved past the axis-intent distance: a drag on `axis` begins. */
  start(axis: GestureAxisValue): void
  move(dx: number, dy: number): void
  /** Every accepted press ends exactly once. */
  end(end: GestureEnd): void
}

const TAP: GestureEnd = { kind: GestureEndKind.Tap }
const CANCEL: GestureEnd = { kind: GestureEndKind.Cancel }

const GestureDomEvent = {
  PointerDown: 'pointerdown',
  PointerMove: 'pointermove',
  PointerUp: 'pointerup',
  PointerCancel: 'pointercancel',
  Click: 'click',
  VisibilityChange: 'visibilitychange',
} as const

const PRIMARY_BUTTON = 0
const HIDDEN_VISIBILITY = 'hidden'

interface CaptureTarget {
  setPointerCapture?(pointerId: number): void
}

interface Press {
  readonly pointerId: number
  readonly x: number
  readonly y: number
  readonly time: number
  readonly tracker: SwipeTracker
  readonly abort: AbortController
  dragging: boolean
}

/**
 * Turns presses on one surface (the home handle, the overview strip) into drags for a
 * `GestureHandler`: one primary pointer at a time, an 8 px axis-intent threshold, every move fed
 * to a `SwipeTracker`, and the click after a drag suppressed. Moves are read from the document
 * for the press's lifetime, so a drag keeps going outside the surface even where pointer capture
 * is unavailable.
 */
export class GestureSensor implements EventListenerObject {
  readonly #el: HTMLElement
  readonly #doc: Document
  readonly #handler: GestureHandler
  #press: Press | null = null
  #suppressClick = false
  #disposed = false

  constructor(el: HTMLElement, handler: GestureHandler, signal: AbortSignal) {
    this.#el = el
    this.#doc = el.ownerDocument
    this.#handler = handler
    if (signal.aborted) {
      this.#disposed = true
      return
    }
    el.addEventListener(GestureDomEvent.PointerDown, this, { signal })
    el.addEventListener(GestureDomEvent.Click, this, { capture: true, signal })
    signal.addEventListener('abort', () => this.#dispose(), { once: true })
  }

  /** A drag (not just a press) is in progress. */
  get dragging(): boolean {
    return this.#press?.dragging ?? false
  }

  /** Abandons the current press; returns whether a drag was in progress. */
  cancel(): boolean {
    const press = this.#press
    if (!press) return false
    this.#end(press)
    this.#handler.end(CANCEL)
    return press.dragging
  }

  handleEvent(event: Event): void {
    switch (event.type) {
      case GestureDomEvent.PointerDown:
        return this.#onDown(event as PointerEvent)
      case GestureDomEvent.PointerMove:
        return this.#onMove(event as PointerEvent)
      case GestureDomEvent.PointerUp:
        return this.#onUp(event as PointerEvent)
      case GestureDomEvent.PointerCancel:
        if ((event as PointerEvent).pointerId === this.#press?.pointerId) this.cancel()
        return
      case GestureDomEvent.Click:
        return this.#onClick(event)
      case GestureDomEvent.VisibilityChange:
        if (this.#doc.visibilityState === HIDDEN_VISIBILITY) this.cancel()
        return
    }
  }

  #onDown(event: PointerEvent): void {
    this.#suppressClick = false
    if (this.#disposed || this.#press || !event.isPrimary || event.button !== PRIMARY_BUTTON) return
    if (!this.#handler.press(event)) return
    // No compatibility mousedown: the terminal keeps its input focus until the drag decides.
    event.preventDefault()
    const press: Press = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      time: event.timeStamp,
      tracker: new SwipeTracker(),
      abort: new AbortController(),
      dragging: false,
    }
    press.tracker.push({ x: event.clientX, y: event.clientY }, event.timeStamp)
    this.#press = press
    const options = { capture: true, signal: press.abort.signal }
    this.#doc.addEventListener(GestureDomEvent.PointerMove, this, options)
    this.#doc.addEventListener(GestureDomEvent.PointerUp, this, options)
    this.#doc.addEventListener(GestureDomEvent.PointerCancel, this, options)
    this.#doc.addEventListener(GestureDomEvent.VisibilityChange, this, options)
    this.#capture(event.pointerId)
  }

  /** Capture keeps a mouse drag alive outside the window; synthetic pointers cannot be captured. */
  #capture(pointerId: number): void {
    const target = this.#el as CaptureTarget
    if (typeof target.setPointerCapture !== 'function') return
    try {
      target.setPointerCapture(pointerId)
    } catch {
      // The document listeners still follow the pointer.
    }
  }

  #onMove(event: PointerEvent): void {
    const press = this.#press
    if (!press || event.pointerId !== press.pointerId) return
    const dx = event.clientX - press.x
    const dy = event.clientY - press.y
    press.tracker.push({ x: event.clientX, y: event.clientY }, event.timeStamp)
    if (!press.dragging) {
      const axis = axisIntent(dx, dy)
      if (axis === null) return
      press.dragging = true
      this.#handler.start(axis)
    }
    this.#handler.move(dx, dy)
  }

  #onUp(event: PointerEvent): void {
    const press = this.#press
    if (!press || event.pointerId !== press.pointerId) return
    this.#end(press)
    if (!press.dragging) {
      this.#handler.end(TAP)
      return
    }
    this.#suppressClick = true
    press.tracker.push({ x: event.clientX, y: event.clientY }, event.timeStamp)
    const release: SwipeRelease = {
      dx: event.clientX - press.x,
      dy: event.clientY - press.y,
      velocity: press.tracker.velocity(event.timeStamp),
      durationMs: Math.max(0, event.timeStamp - press.time),
    }
    this.#handler.end({ kind: GestureEndKind.Release, release })
  }

  /** A drag is not a tap: the click that may follow it never reaches a card. */
  #onClick(event: Event): void {
    if (!this.#suppressClick) return
    this.#suppressClick = false
    event.preventDefault()
    event.stopPropagation()
  }

  #end(press: Press): void {
    press.abort.abort()
    if (this.#press === press) this.#press = null
  }

  #dispose(): void {
    this.#disposed = true
    const press = this.#press
    if (press) this.#end(press)
  }
}
