import type { RelativeMotion } from './pointer-constraints'
import { eventMicroseconds } from './pointer-lock'
import { WlPointerAxis, WlPointerAxisSource, WlPointerButtonState } from './protocol/enums'
import type { SurfaceHit } from './surface-tree'
import {
  WorkerInType,
  type HitTarget,
  type InputTarget,
  type WorkerInMessage,
} from './worker-protocol'

const BrowserButton = {
  Primary: 0,
  Auxiliary: 1,
  Secondary: 2,
  Back: 3,
  Forward: 4,
} as const

const LinuxButton = {
  Left: 0x110,
  Right: 0x111,
  Middle: 0x112,
  Side: 0x113,
  Extra: 0x114,
} as const

const TOUCH_POINTER = 'touch'
const WHEEL_LINE_PX = 16
const WHEEL_PAGE_PX = 120

function mapPointerButton(button: number): number | null {
  switch (button) {
    case BrowserButton.Primary:
      return LinuxButton.Left
    case BrowserButton.Auxiliary:
      return LinuxButton.Middle
    case BrowserButton.Secondary:
      return LinuxButton.Right
    case BrowserButton.Back:
      return LinuxButton.Side
    case BrowserButton.Forward:
      return LinuxButton.Extra
    default:
      return null
  }
}

function normalizeWheelDelta(delta: number, deltaMode: number): number {
  if (deltaMode === WheelEvent.DOM_DELTA_LINE) return delta * WHEEL_LINE_PX
  if (deltaMode === WheelEvent.DOM_DELTA_PAGE) return delta * WHEEL_PAGE_PX
  return delta
}

function isHeld(event: MouseEvent): boolean {
  return event.buttons !== 0
}

/** A surface under a point, by its name on the page and the one that the worker has for it. */
export interface InputHit extends SurfaceHit, InputTarget {}

/** The surfaces of one window or popup, as its input sees them. */
export interface InputSurfaces {
  acceptsInput(): boolean
  readonly rootIncarnation: number
  readonly connectionGen: number
  /** The topmost surface that takes input at a point of the root. */
  hitTest(x: number, y: number): InputHit | null
  /** The same point in the coordinates of a surface, also outside it. `null` if it is not shown. */
  toSurface(key: string, x: number, y: number): { x: number; y: number } | null
  /** Whether the surface holds the page's Pointer Lock. */
  isLocked(key: string): boolean
}

const POINTER_DOWN = 'pointerdown'
const POINTER_UP = 'pointerup'

type PointerEventName =
  | 'pointerover'
  | 'pointermove'
  | typeof POINTER_DOWN
  | typeof POINTER_UP
  | 'pointercancel'
  | 'pointerleave'

const ignore = () => {}

/**
 * Pointer, touch and wheel input of one window or popup. It listens on the root element, because
 * the canvas under the pointer need not be the surface that takes the input: a surface with a
 * hole in its input region passes it on to the one below.
 */
export class SurfaceInput {
  readonly #element: HTMLElement
  readonly #surfaces: InputSurfaces
  readonly #post: (message: WorkerInMessage) => void
  /** The surface each touch began on. */
  readonly #touches = new Map<number, InputHit>()
  /** The surface the pointer is in, and the last position reported there. */
  #focus: InputHit | null = null
  /** The focused surface went away. No other surface gets the rest of a drag. */
  #lostFocus = false
  /** A held pointer may cross roots after a swap. Only a new down starts another drag. */
  #awaitsPress: boolean

  constructor(
    element: HTMLElement,
    surfaces: InputSurfaces,
    post: (message: WorkerInMessage) => void,
    awaitsPress: boolean,
  ) {
    this.#element = element
    this.#surfaces = surfaces
    this.#post = post
    this.#awaitsPress = awaitsPress
    // The client scrolls its own content, and the browser cancels every touch that it pans with.
    element.style.touchAction = 'none'
    // `pointerover` also fires for a still pointer when the canvas under it changes.
    this.#on('pointerover', (event) => void this.#updateFocus(event, isHeld(event)), ignore)
    this.#on('pointermove', this.#pointerMove, this.#touchMove)
    this.#on(POINTER_DOWN, this.#pointerDown, this.#touchDown)
    this.#on(POINTER_UP, this.#pointerUp, this.#touchUp)
    this.#on('pointercancel', ignore, this.#touchCancel)
    this.#on('pointerleave', () => void this.#setFocus(null), ignore)
    element.addEventListener('wheel', this.#wheel, { passive: true })
  }

  /** Forget every root before releasing a capture can send another DOM event. */
  static suspend(inputs: Iterable<SurfaceInput>): void {
    const captures: [HTMLElement, number][] = []
    for (const input of inputs) {
      for (const id of input.#touches.keys()) captures.push([input.#element, id])
      input.#touches.clear()
      input.#awaitsPress = true
      input.#focus = null
      input.#lostFocus = false
    }
    for (const [element, id] of captures) {
      try {
        element.releasePointerCapture(id)
      } catch {
        // The browser may already have retired the pointer.
      }
    }
  }

  /** Defer the leave until the next pointer event, even if this surface rejoins first. */
  detach(key: string): void {
    if (this.#focus?.key === key) this.#lostFocus = true
  }

  /** The window or popup closed. The page sends no event for an element that is taken away. */
  leave(): void {
    this.#setFocus(null)
  }

  #on(
    type: PointerEventName,
    pointer: (event: PointerEvent) => void,
    touch: (event: PointerEvent) => void,
  ): void {
    this.#element.addEventListener(type, (event) => {
      if (!this.#surfaces.acceptsInput()) return
      if (event.pointerType === TOUCH_POINTER) return touch(event)
      if (type === POINTER_DOWN) this.#awaitsPress = false
      if (this.#awaitsPress && (isHeld(event) || type === POINTER_UP)) return
      pointer(event)
    })
  }

  #pointOf(event: MouseEvent): { x: number; y: number } {
    const rect = this.#element.getBoundingClientRect()
    return { x: event.clientX - rect.left, y: event.clientY - rect.top }
  }

  /**
   * Which surface has the pointer, and where. A locked pointer stays where the lock began, even
   * if the canvas moves underneath. While a button is held, the pointer stays with the surface
   * that was pressed and may be outside it. If that surface goes away, no other one gets the rest
   * of its drag.
   */
  #updateFocus(event: MouseEvent, held: boolean): InputHit | null {
    if (this.#lostFocus) {
      this.#setFocus(null)
      if (held) return null
      this.#lostFocus = false
    }
    const focus = this.#focus
    if (focus && this.#surfaces.isLocked(focus.key)) return focus
    const { x, y } = this.#pointOf(event)
    if (!focus || !held) return this.#setFocus(this.#surfaces.hitTest(x, y))
    const pos = this.#surfaces.toSurface(focus.key, x, y)
    this.#lostFocus = pos === null
    return this.#setFocus(pos && { ...focus, ...pos })
  }

  #target({ connectionGen, surfaceId, surfaceIncarnation, newestLink }: InputHit): HitTarget {
    return {
      connectionGen,
      surfaceId,
      surfaceIncarnation,
      rootIncarnation: this.#surfaces.rootIncarnation,
      newestLink,
    }
  }

  #setFocus(next: InputHit | null): InputHit | null {
    const { connectionGen } = this.#surfaces
    const previous = this.#focus
    if (previous?.key === next?.key) return next
    this.#focus = next
    if (previous) {
      const { surfaceId } = previous
      this.#post({ type: WorkerInType.PointerLeave, connectionGen, surfaceId })
    }
    if (next) {
      const { x, y } = next
      this.#post({ type: WorkerInType.PointerEnter, ...this.#target(next), x, y })
    }
    return next
  }

  /**
   * Tells the client where the pointer is, and returns whether a surface has it. The surface may
   * have moved under a pointer that did not, so any event can bring a new place.
   */
  #track(event: MouseEvent, held: boolean, relative?: RelativeMotion): boolean {
    const focus = this.#updateFocus(event, held)
    if (!focus) return false
    const last = this.#focus
    const isNews = last && (last.x !== focus.x || last.y !== focus.y)
    if (isNews || relative) this.#motion(event, focus, relative)
    return true
  }

  readonly #pointerMove = (event: PointerEvent): void => {
    this.#track(event, isHeld(event), {
      utimeUs: eventMicroseconds(event.timeStamp),
      dx: event.movementX,
      dy: event.movementY,
    })
  }

  readonly #pointerDown = (event: PointerEvent): void => {
    if (this.#track(event, false)) this.#button(event, WlPointerButtonState.Pressed)
  }

  #motion(event: MouseEvent, focus: InputHit, relative?: RelativeMotion): void {
    this.#focus = focus
    this.#post({
      type: WorkerInType.PointerMotion,
      ...this.#target(focus),
      timeMs: Math.round(event.timeStamp),
      x: focus.x,
      y: focus.y,
      relative,
    })
  }

  /** Once every button is up, the pointer moves on to the surface that is under it. */
  readonly #pointerUp = (event: PointerEvent): void => {
    if (this.#focus && this.#track(event, true)) {
      this.#button(event, WlPointerButtonState.Released)
    }
    if (!isHeld(event)) this.#track(event, false)
  }

  #button(event: PointerEvent, state: number): void {
    const button = mapPointerButton(event.button)
    if (button === null || !this.#focus) return
    this.#post({
      type: WorkerInType.PointerButton,
      ...this.#target(this.#focus),
      timeMs: Math.round(event.timeStamp),
      button,
      state,
    })
  }

  readonly #touchDown = (event: PointerEvent): void => {
    const { x, y } = this.#pointOf(event)
    const hit = this.#surfaces.hitTest(x, y)
    if (!hit) return
    this.#capture(event.pointerId)
    this.#touches.set(event.pointerId, hit)
    this.#post({
      type: WorkerInType.TouchDown,
      ...this.#target(hit),
      timeMs: Math.round(event.timeStamp),
      touchId: event.pointerId,
      x: hit.x,
      y: hit.y,
    })
  }

  /**
   * The browser ties a touch to the canvas it began on, so this element would miss its end once
   * that canvas is gone or in another window. A pointer made by a script cannot be captured.
   */
  #capture(pointerId: number): void {
    try {
      this.#element.setPointerCapture(pointerId)
    } catch {
      // Its events still bubble up from the canvas.
    }
  }

  /** A touch belongs to the surface it began on until it ends, and moves only while that shows. */
  readonly #touchMove = (event: PointerEvent): void => {
    const hit = this.#touches.get(event.pointerId)
    if (!hit) return
    const point = this.#pointOf(event)
    const pos = this.#surfaces.toSurface(hit.key, point.x, point.y)
    if (!pos) return
    this.#post({
      type: WorkerInType.TouchMotion,
      ...this.#target(hit),
      timeMs: Math.round(event.timeStamp),
      touchId: event.pointerId,
      x: pos.x,
      y: pos.y,
    })
  }

  readonly #touchUp = (event: PointerEvent): void => {
    if (!this.#touches.delete(event.pointerId)) return
    this.#post({
      type: WorkerInType.TouchUp,
      connectionGen: this.#surfaces.connectionGen,
      timeMs: Math.round(event.timeStamp),
      touchId: event.pointerId,
    })
  }

  /** The client's other touches go on if it never got this one, so they stay known here. */
  readonly #touchCancel = (event: PointerEvent): void => {
    if (!this.#touches.delete(event.pointerId)) return
    const { connectionGen } = this.#surfaces
    this.#post({ type: WorkerInType.TouchCancel, connectionGen, touchId: event.pointerId })
  }

  readonly #wheel = (event: WheelEvent): void => {
    if (!this.#surfaces.acceptsInput() || (this.#awaitsPress && isHeld(event))) return
    if (!this.#track(event, isHeld(event))) return
    this.#scroll(event, WlPointerAxis.VerticalScroll, event.deltaY)
    this.#scroll(event, WlPointerAxis.HorizontalScroll, event.deltaX)
  }

  #scroll(event: WheelEvent, axis: number, delta: number): void {
    const value = normalizeWheelDelta(delta, event.deltaMode)
    if (value === 0 || !this.#focus) return
    this.#post({
      type: WorkerInType.PointerAxis,
      ...this.#target(this.#focus),
      timeMs: Math.round(event.timeStamp),
      axis,
      value,
      discrete: Math.sign(value),
      source: WlPointerAxisSource.Wheel,
    })
  }
}
