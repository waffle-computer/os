import type { FrameClock } from '../engine/output'
import { DomPointer, PointerDomEvent, type SensorTimers } from './pointer'
import {
  axisIntent,
  SwipeConst,
  SwipeTracker,
  type GestureAxisValue,
  type SwipeRelease,
} from './swipe'

export const GestureEndKind = {
  /** A drag was released. */
  Release: 'release',
  /** The press lifted before it became a drag. */
  Tap: 'tap',
  /**
   * The press or drag was abandoned: pointer cancel, a hidden page, the owner, or a press whose
   * pointerup never arrived.
   */
  Cancel: 'cancel',
} as const

export type GestureEnd =
  | { readonly kind: typeof GestureEndKind.Release; readonly release: SwipeRelease }
  | { readonly kind: typeof GestureEndKind.Tap | typeof GestureEndKind.Cancel }

/** What a press on one surface reports; all distances are from the press, its hold or `restart`. */
export interface GestureHandler {
  /** A primary press landed on the surface; `false` leaves it to others. */
  press(event: PointerEvent): boolean
  /** The press moved past the axis-intent distance: a drag on `axis` begins. */
  start(axis: GestureAxisValue): void
  /**
   * The press rested at (`clientX`, `clientY`) for `HoldMs`: `true` makes it a drag from there, with
   * no `start`. A surface without this never holds.
   */
  hold?(clientX: number, clientY: number): boolean
  move(dx: number, dy: number): void
  /** Every accepted press ends exactly once. */
  end(end: GestureEnd): void
}

const TAP: GestureEnd = { kind: GestureEndKind.Tap }
const CANCEL: GestureEnd = { kind: GestureEndKind.Cancel }

/** What a hold is timed with. */
export interface GestureClock extends FrameClock, SensorTimers {}

const CONTEXT_MENU = 'contextmenu'

interface CaptureTarget {
  setPointerCapture?(pointerId: number): void
}

interface Press {
  readonly pointerId: number
  /** Where the pointer's travel is measured from. */
  x: number
  y: number
  readonly time: number
  readonly tracker: SwipeTracker
  readonly abort: AbortController
  dragging: boolean
  /** Where the pointer was last seen. */
  lastX: number
  lastY: number
  /** What waits for the press to become a hold: the timer, then the frame after it. */
  holdTimer: number | null
  holdFrame: number | null
}

/**
 * Turns presses on one surface (the home handle, the overview strip) into drags for a
 * `GestureHandler`: one primary pointer at a time, an 8 px axis-intent threshold, every move fed
 * to a `SwipeTracker`, and the click after a drag suppressed. A press ends as exactly one of a tap,
 * a drag, or a hold on surfaces that ask for one. Moves are read from the document
 * for the press's lifetime, so a drag keeps going outside the surface even where pointer capture
 * is unavailable. A press whose pointerup never arrived ends at the next sign of it: a mouse
 * moving with its button up, or a new primary press.
 */
export class GestureSensor implements EventListenerObject {
  readonly #el: HTMLElement
  readonly #doc: Document
  readonly #handler: GestureHandler
  readonly #clock: GestureClock
  #press: Press | null = null
  #suppressClick = false
  #disposed = false

  constructor(el: HTMLElement, handler: GestureHandler, clock: GestureClock, signal: AbortSignal) {
    this.#el = el
    this.#doc = el.ownerDocument
    this.#handler = handler
    this.#clock = clock
    if (signal.aborted) {
      this.#disposed = true
      return
    }
    el.addEventListener(PointerDomEvent.PointerDown, this, { signal })
    el.addEventListener(PointerDomEvent.Click, this, { capture: true, signal })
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
    // A mouse whose button is still down clicks when it lets go, and that click is the drag's.
    this.#suppressClick = press.dragging
    this.#end(press)
    this.#handler.end(CANCEL)
    return press.dragging
  }

  /** The press goes on from where the pointer was last seen, with no travel or speed yet. */
  restart(): void {
    const press = this.#press
    if (!press) return
    press.x = press.lastX
    press.y = press.lastY
    press.tracker.forget()
  }

  /** The way along the strip a release now would throw it: 1 for the next card, -1, or 0. */
  get heading(): number {
    const speed = this.#press?.tracker.velocity().x ?? 0
    return Math.sign(-speed)
  }

  /** Only what the pointer does from now on counts toward the speed it is released with. */
  forgetSpeed(): void {
    this.#press?.tracker.forget()
  }

  handleEvent(event: Event): void {
    switch (event.type) {
      // The surface's own listeners…
      case PointerDomEvent.PointerDown:
        return this.#onDown(event as PointerEvent)
      case PointerDomEvent.Click:
        return this.#onClick(event)
      // …and the document's, for the press's lifetime.
      case PointerDomEvent.PointerMove:
        return this.#onMove(event as PointerEvent)
      case PointerDomEvent.PointerUp:
        return this.#onUp(event as PointerEvent)
      case PointerDomEvent.PointerCancel:
      case PointerDomEvent.VisibilityChange:
        if (this.#abandons(event)) this.cancel()
        return
      // A long press on a touch screen is a hold here, not a request for the browser's menu.
      case CONTEXT_MENU:
        return event.preventDefault()
    }
  }

  /** The browser took the press's pointer, or the page was hidden. */
  #abandons(event: Event): boolean {
    if (event.type === PointerDomEvent.VisibilityChange) {
      return this.#doc.visibilityState === DomPointer.HiddenVisibility
    }
    return (event as PointerEvent).pointerId === this.#press?.pointerId
  }

  #onDown(event: PointerEvent): void {
    const primary = event.isPrimary && event.button === DomPointer.PrimaryButton
    // A new primary press means the last one was let go where no pointerup reached us.
    if (primary) this.cancel()
    this.#suppressClick = false
    if (this.#disposed || !primary) return
    if (!this.#handler.press(event) || this.#disposed) return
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
      lastX: event.clientX,
      lastY: event.clientY,
      holdTimer: null,
      holdFrame: null,
    }
    press.tracker.push({ x: event.clientX, y: event.clientY }, event.timeStamp)
    this.#press = press
    const options = { capture: true, signal: press.abort.signal }
    this.#doc.addEventListener(PointerDomEvent.PointerMove, this, options)
    this.#doc.addEventListener(PointerDomEvent.PointerUp, this, options)
    this.#doc.addEventListener(PointerDomEvent.PointerCancel, this, options)
    this.#doc.addEventListener(PointerDomEvent.VisibilityChange, this, options)
    if (!this.#handler.hold) return
    this.#doc.addEventListener(CONTEXT_MENU, this, options)
    press.holdTimer = this.#clock.setTimer(() => this.#holdSoon(press), SwipeConst.HoldMs)
  }

  /**
   * The press has rested long enough, as far as this page has seen. A busy page runs the timer late,
   * ahead of moves it has not delivered yet; they come before the next frame, and may be a drag.
   */
  #holdSoon(press: Press): void {
    if (this.#press !== press) return
    press.holdTimer = null
    press.holdFrame = this.#clock.requestFrame(() => this.#hold(press))
  }

  #hold(press: Press): void {
    press.holdFrame = null
    if (this.#press !== press || !this.#handler.hold?.(press.lastX, press.lastY)) return
    if (this.#disposed) return
    press.x = press.lastX
    press.y = press.lastY
    press.dragging = true
    this.#capture(press.pointerId)
  }

  /** The press is decided, or over: it no longer waits to become a hold. */
  #dropHold(press: Press): void {
    if (press.holdTimer !== null) this.#clock.clearTimer(press.holdTimer)
    if (press.holdFrame !== null) this.#clock.cancelFrame(press.holdFrame)
    press.holdTimer = null
    press.holdFrame = null
  }

  /**
   * Capture keeps a mouse drag alive outside the window. Only a drag takes it: the browser sends a
   * captured press's click to the surface, so a tap would never reach what it landed on. Synthetic
   * pointers cannot be captured.
   */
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
    const released = (event.buttons & DomPointer.PrimaryButtonMask) === 0
    // A mouse or pen moving with its button up was let go where no pointerup reached us.
    if (released && event.pointerType !== DomPointer.Touch) {
      this.#finish(press, event.timeStamp, CANCEL)
      return
    }
    this.#follow(press, event)
  }

  #onUp(event: PointerEvent): void {
    const press = this.#press
    if (!press || event.pointerId !== press.pointerId) return
    // The release may bring travel no move reported: it counts like any other.
    this.#follow(press, event)
    this.#suppressClick = press.dragging
    this.#finish(press, event.timeStamp, TAP)
  }

  /** The pointer is at `event`: the press becomes a drag once it is far enough, and follows it. */
  #follow(press: Press, event: PointerEvent): void {
    press.lastX = event.clientX
    press.lastY = event.clientY
    press.tracker.push({ x: event.clientX, y: event.clientY }, event.timeStamp)
    const dx = event.clientX - press.x
    const dy = event.clientY - press.y
    if (!press.dragging) {
      const axis = axisIntent(dx, dy)
      if (axis === null) return
      press.dragging = true
      this.#dropHold(press)
      this.#capture(press.pointerId)
      this.#handler.start(axis)
    }
    if (this.#press === press) this.#handler.move(dx, dy)
  }

  /** Ends `press` where the pointer was last seen at `time`: a drag is released. */
  #finish(press: Press, time: number, undragged: GestureEnd): void {
    this.#end(press)
    if (!press.dragging) {
      this.#handler.end(undragged)
      return
    }
    const release: SwipeRelease = {
      dx: press.lastX - press.x,
      dy: press.lastY - press.y,
      velocity: press.tracker.velocity(time),
      durationMs: Math.max(0, time - press.time),
    }
    this.#handler.end({ kind: GestureEndKind.Release, release })
  }

  /**
   * A drag is not a tap: the click that may follow it never reaches a card. Only the click right
   * after the drag's pointerup is eaten; a keyboard click (`detail` 0) never follows a drag.
   */
  #onClick(event: Event): void {
    const suppress = this.#suppressClick && (event as MouseEvent).detail !== 0
    this.#suppressClick = false
    if (!suppress) return
    event.preventDefault()
    event.stopPropagation()
  }

  #end(press: Press): void {
    press.abort.abort()
    this.#dropHold(press)
    if (this.#press === press) this.#press = null
  }

  #dispose(): void {
    this.#disposed = true
    const press = this.#press
    if (!press) return
    this.#end(press)
    if (!press.dragging) return
    try {
      this.#el.releasePointerCapture(press.pointerId)
    } catch {
      // The browser may already have released it.
    }
  }
}
