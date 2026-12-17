import { WindowKind, type ResizeEdgeValue, type WindowKindValue } from '../contract'
import { WmCommandKind, type WmCommand } from '../engine/commands'
import type { FrameClock } from '../engine/output'
import { hitPart, isControlPart, WmPart, type PartHit, type PartNode } from './parts'

/** Activation constraints for window-chrome gestures (dnd-kit `PointerSensor` style). */
export const PointerActivation = {
  /** Mouse/pen title-bar drags start past this distance, so clicks stay clicks. */
  MouseDistancePx: 3,
  /** Touch title-bar drags start after a hold this long… */
  TouchHoldMs: 250,
  /** …that stays within this distance of the press. */
  TouchTolerancePx: 5,
} as const

export const PointerDomEvent = {
  PointerDown: 'pointerdown',
  PointerMove: 'pointermove',
  PointerUp: 'pointerup',
  PointerCancel: 'pointercancel',
  MouseDown: 'mousedown',
  Click: 'click',
  VisibilityChange: 'visibilitychange',
  PointerLockChange: 'pointerlockchange',
} as const

/** DOM pointer values the WM sensors read. */
export const DomPointer = {
  Touch: 'touch',
  PrimaryButton: 0,
  /** `PointerEvent.buttons` bit for the primary button. */
  PrimaryButtonMask: 1,
  HiddenVisibility: 'hidden',
} as const

const LISTENED: readonly string[] = Object.values(PointerDomEvent)

/** What sensors need from the engine; `WmEngine` satisfies it structurally. */
export interface SensorEngine {
  run(commands: readonly WmCommand[]): void
  readonly frame: { flush(): void }
  readonly focusedId: string | null
  readonly interacting: boolean
  get(id: string): { readonly kind: WindowKindValue } | undefined
}

export interface SensorTimers {
  setTimer(callback: () => void, ms: number): number
  clearTimer(handle: number): void
}

export interface PointerSensorOptions {
  readonly engine: SensorEngine
  readonly clock: FrameClock
  readonly timers: SensorTimers
}

interface CaptureTarget {
  setPointerCapture?(pointerId: number): void
  releasePointerCapture?(pointerId: number): void
}

const GesturePhase = {
  Pending: 'pending',
  Active: 'active',
} as const

interface PendingGesture {
  readonly phase: typeof GesturePhase.Pending
  readonly pointerId: number
  readonly windowId: string
  readonly startX: number
  readonly startY: number
  readonly touch: boolean
  readonly capture: CaptureTarget
  holdTimer: number | null
}

interface ActiveGesture {
  readonly phase: typeof GesturePhase.Active
  readonly pointerId: number
  readonly windowId: string
  readonly capture: CaptureTarget | null
  lastX: number
  lastY: number
  dx: number
  dy: number
  frame: number | null
}

type Gesture = PendingGesture | ActiveGesture

interface TrackedPointer {
  readonly pointerId: number
  readonly x: number
  readonly y: number
  readonly down: boolean
}

function isPrimaryPress(event: PointerEvent): boolean {
  return event.button === DomPointer.PrimaryButton && event.isPrimary
}

function asCaptureTarget(node: PartNode): CaptureTarget {
  return node as unknown as CaptureTarget
}

/**
 * Turns presses on window chrome into WM commands for one document: focus on press, title-bar
 * moves and edge resizes with activation constraints, rAF-coalesced deltas flushed in the same
 * frame, and programmatic `adopt()` for client-initiated moves and resizes.
 */
export class PointerSensor implements EventListenerObject {
  readonly #doc: Document
  readonly #engine: SensorEngine
  readonly #clock: FrameClock
  readonly #timers: SensorTimers
  #gesture: Gesture | null = null
  #tracked: TrackedPointer | null = null
  #suppressClickIn: string | null = null
  #disposed = false

  constructor(doc: Document, options: PointerSensorOptions, signal: AbortSignal) {
    this.#doc = doc
    this.#engine = options.engine
    this.#clock = options.clock
    this.#timers = options.timers
    if (signal.aborted) {
      this.#disposed = true
      return
    }
    for (const type of LISTENED) doc.addEventListener(type, this, { capture: true, signal })
    signal.addEventListener('abort', () => this.#dispose(), { once: true })
  }

  /** A move or resize is following the pointer. */
  get active(): boolean {
    return this.#gesture?.phase === GesturePhase.Active
  }

  handleEvent(event: Event): void {
    switch (event.type) {
      case PointerDomEvent.PointerDown:
        return this.#onDown(event as PointerEvent)
      case PointerDomEvent.PointerMove:
        return this.#onMove(event as PointerEvent)
      case PointerDomEvent.PointerUp:
        return this.#onUp(event as PointerEvent)
      case PointerDomEvent.PointerCancel:
        return this.#onCancel(event as PointerEvent)
      case PointerDomEvent.MouseDown:
        return this.#onMouseDown(event)
      case PointerDomEvent.Click:
        return this.#onClick(event)
      case PointerDomEvent.VisibilityChange:
        if (this.#doc.visibilityState === DomPointer.HiddenVisibility) this.cancel()
        return
      case PointerDomEvent.PointerLockChange:
        if (this.#locked) this.cancel()
        return
    }
  }

  /**
   * A page Pointer Lock (a Wayland client's `zwp_locked_pointer_v1`) owns the pointer: its
   * events start no WM gesture, and a lock that begins mid-gesture cancels the gesture.
   * Engines without Pointer Lock (iOS WebKit) leave `pointerLockElement` undefined.
   */
  get #locked(): boolean {
    return Boolean(this.#doc.pointerLockElement)
  }

  /** Cancels the current gesture; returns whether a move or resize was in progress. */
  cancel(): boolean {
    const gesture = this.#gesture
    if (!gesture) return false
    this.#gesture = null
    if (gesture.phase === GesturePhase.Pending) {
      this.#clearHold(gesture)
      return false
    }
    this.#stopFrames(gesture)
    this.#run([{ kind: WmCommandKind.CancelInteraction }])
    return true
  }

  /**
   * Starts an already-active move (`edge === null`) or resize on the pointer this document saw
   * last, if its primary button is still down. Used for `xdg_toplevel.move`/`resize` requests.
   */
  adopt(windowId: string, edge: ResizeEdgeValue | null): boolean {
    const tracked = this.#tracked
    if (this.#disposed || this.#locked || !tracked?.down || this.#gesture) return false
    const begin: WmCommand =
      edge === null
        ? { kind: WmCommandKind.BeginMove, id: windowId }
        : { kind: WmCommandKind.BeginResize, id: windowId, edge }
    this.#run([begin])
    if (!this.#engine.interacting) return false
    this.#gesture = {
      phase: GesturePhase.Active,
      pointerId: tracked.pointerId,
      windowId,
      capture: null,
      lastX: tracked.x,
      lastY: tracked.y,
      dx: 0,
      dy: 0,
      frame: null,
    }
    return true
  }

  /** The last pointer this document saw is pressed. */
  get pointerDown(): boolean {
    return this.#tracked?.down ?? false
  }

  /** Remembers the primary pointer for `adopt()`; other touches never replace it. */
  #track(event: PointerEvent, down: boolean): void {
    if (!event.isPrimary) return
    this.#tracked = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, down }
  }

  #onDown(event: PointerEvent): void {
    this.#track(event, event.button === DomPointer.PrimaryButton)
    this.#suppressClickIn = null
    const hit = hitPart(event.target)
    if (!hit) return
    if (isControlPart(hit.part)) {
      event.preventDefault()
      return
    }
    const kind = this.#engine.get(hit.windowId)?.kind
    if (kind === undefined) return
    const chrome = hit.part === WmPart.Title || hit.part === WmPart.Edge
    if (chrome) event.preventDefault()
    const touch = event.pointerType === DomPointer.Touch
    const startable = chrome && this.#gesture === null && isPrimaryPress(event) && !this.#locked
    const commands: WmCommand[] = []
    // Terminals take touch focus on pointerup so Ghostty keeps tap and scroll ownership.
    if (!touch || kind !== WindowKind.Terminal) {
      commands.push({ kind: WmCommandKind.Focus, id: hit.windowId })
    }
    if (startable && hit.part === WmPart.Edge) {
      commands.push({ kind: WmCommandKind.BeginResize, id: hit.windowId, edge: hit.edge })
    }
    if (commands.length > 0) this.#run(commands)
    if (!startable) return
    if (hit.part === WmPart.Edge) {
      this.#activate(event.pointerId, hit, event.clientX, event.clientY)
      return
    }
    this.#pend(event, hit, touch)
  }

  #pend(event: PointerEvent, hit: PartHit, touch: boolean): void {
    const gesture: PendingGesture = {
      phase: GesturePhase.Pending,
      pointerId: event.pointerId,
      windowId: hit.windowId,
      startX: event.clientX,
      startY: event.clientY,
      touch,
      capture: asCaptureTarget(hit.element),
      holdTimer: null,
    }
    this.#gesture = gesture
    if (!touch) return
    gesture.holdTimer = this.#timers.setTimer(() => {
      gesture.holdTimer = null
      if (this.#gesture !== gesture) return
      const tracked = this.#tracked
      this.#begin(gesture, tracked?.x ?? gesture.startX, tracked?.y ?? gesture.startY)
    }, PointerActivation.TouchHoldMs)
  }

  /** Starts the move a pending title-bar press was waiting for. */
  #begin(pending: PendingGesture, x: number, y: number): void {
    this.#gesture = null
    this.#run([{ kind: WmCommandKind.BeginMove, id: pending.windowId }])
    if (!this.#engine.interacting) return
    const active = this.#startActive(pending.pointerId, pending.windowId, pending.capture, x, y)
    active.dx = x - pending.startX
    active.dy = y - pending.startY
    this.#schedule(active)
  }

  /** Becomes the active gesture for a resize the engine already accepted. */
  #activate(pointerId: number, hit: PartHit, x: number, y: number): void {
    if (!this.#engine.interacting) return
    this.#startActive(pointerId, hit.windowId, asCaptureTarget(hit.element), x, y)
  }

  #startActive(
    pointerId: number,
    windowId: string,
    capture: CaptureTarget,
    x: number,
    y: number,
  ): ActiveGesture {
    const active: ActiveGesture = {
      phase: GesturePhase.Active,
      pointerId,
      windowId,
      capture,
      lastX: x,
      lastY: y,
      dx: 0,
      dy: 0,
      frame: null,
    }
    this.#gesture = active
    if (typeof capture.setPointerCapture !== 'function') return active
    try {
      capture.setPointerCapture(pointerId)
    } catch {
      // The pointer is gone (released before activation): nothing will end this gesture.
      this.cancel()
    }
    return active
  }

  #onMove(event: PointerEvent): void {
    const down = (event.buttons & DomPointer.PrimaryButtonMask) === DomPointer.PrimaryButtonMask
    this.#track(event, down)
    const gesture = this.#gesture
    if (!gesture || gesture.pointerId !== event.pointerId) return
    if (gesture.phase === GesturePhase.Pending) {
      this.#checkActivation(gesture, event)
      return
    }
    // The button came up where this document saw no pointerup (an uncaptured drag released
    // outside the viewport): end the gesture without the buttonless move.
    if (!down && event.pointerType !== DomPointer.Touch) {
      this.#run(this.#finish(gesture))
      return
    }
    gesture.dx += event.clientX - gesture.lastX
    gesture.dy += event.clientY - gesture.lastY
    gesture.lastX = event.clientX
    gesture.lastY = event.clientY
    this.#schedule(gesture)
  }

  #checkActivation(gesture: PendingGesture, event: PointerEvent): void {
    const distance = Math.hypot(event.clientX - gesture.startX, event.clientY - gesture.startY)
    if (gesture.touch) {
      if (distance > PointerActivation.TouchTolerancePx) this.cancel()
      return
    }
    if (distance < PointerActivation.MouseDistancePx) return
    this.#begin(gesture, event.clientX, event.clientY)
  }

  #schedule(gesture: ActiveGesture): void {
    if (gesture.frame !== null || (gesture.dx === 0 && gesture.dy === 0)) return
    gesture.frame = this.#clock.requestFrame(() => {
      gesture.frame = null
      if (this.#gesture !== gesture || this.#disposed) return
      const commands = this.#takeDelta(gesture)
      if (commands.length > 0) this.#run(commands)
    })
  }

  #takeDelta(gesture: ActiveGesture): WmCommand[] {
    if (gesture.dx === 0 && gesture.dy === 0) return []
    const delta: WmCommand = { kind: WmCommandKind.PointerDelta, dx: gesture.dx, dy: gesture.dy }
    gesture.dx = 0
    gesture.dy = 0
    return [delta]
  }

  #onUp(event: PointerEvent): void {
    this.#track(event, false)
    const gesture = this.#gesture
    const ended = gesture && gesture.pointerId === event.pointerId ? this.#finish(gesture) : []
    const commands = ended.concat(this.#touchTitleFocus(event))
    if (commands.length > 0) this.#run(commands)
  }

  /** Terminals take touch focus from their title bar on pointerup, not pointerdown. */
  #touchTitleFocus(event: PointerEvent): WmCommand[] {
    const hit = hitPart(event.target)
    if (event.pointerType !== DomPointer.Touch || hit?.part !== WmPart.Title) return []
    if (this.#engine.get(hit.windowId)?.kind !== WindowKind.Terminal) return []
    return [{ kind: WmCommandKind.Focus, id: hit.windowId }]
  }

  /** Ends a gesture on pointerup: the last coalesced delta and the end land in one solve. */
  #finish(gesture: Gesture): WmCommand[] {
    this.#gesture = null
    if (gesture.phase === GesturePhase.Pending) {
      this.#clearHold(gesture)
      return []
    }
    this.#stopFrames(gesture)
    this.#suppressClickIn = gesture.windowId
    return this.#takeDelta(gesture).concat({ kind: WmCommandKind.EndInteraction })
  }

  #onCancel(event: PointerEvent): void {
    this.#track(event, false)
    if (this.#gesture?.pointerId === event.pointerId) this.cancel()
  }

  #onMouseDown(event: Event): void {
    const hit = hitPart(event.target)
    if (!hit) return
    const chrome = hit.part === WmPart.Title || hit.part === WmPart.Edge
    // Compatibility mousedown on chrome or terminal padding must not blur the focused input.
    const padding = hit.direct && this.#engine.get(hit.windowId)?.kind === WindowKind.Terminal
    if (chrome || padding) event.preventDefault()
  }

  /**
   * The click right after a drag's pointerup is eaten. A keyboard click (`detail` 0) never
   * follows a drag, so it always goes through, even when the drag produced no click of its own.
   */
  #onClick(event: Event): void {
    const hit = hitPart(event.target)
    const suppressed = this.#suppressClickIn
    this.#suppressClickIn = null
    if (!hit) return
    if (suppressed === hit.windowId && (event as MouseEvent).detail !== 0) {
      event.preventDefault()
      event.stopPropagation()
      return
    }
    if (!hit.direct || this.#engine.get(hit.windowId)?.kind !== WindowKind.Terminal) return
    this.#run([{ kind: WmCommandKind.Focus, id: hit.windowId }])
  }

  #run(commands: readonly WmCommand[]): void {
    if (this.#disposed) return
    this.#engine.run(commands)
    this.#engine.frame.flush()
  }

  #clearHold(gesture: PendingGesture): void {
    if (gesture.holdTimer === null) return
    this.#timers.clearTimer(gesture.holdTimer)
    gesture.holdTimer = null
  }

  #stopFrames(gesture: ActiveGesture): void {
    if (gesture.frame !== null) {
      this.#clock.cancelFrame(gesture.frame)
      gesture.frame = null
    }
    const capture = gesture.capture
    if (!capture || typeof capture.releasePointerCapture !== 'function') return
    try {
      capture.releasePointerCapture(gesture.pointerId)
    } catch {
      // Capture was already released with the pointer.
    }
  }

  #dispose(): void {
    this.#disposed = true
    const gesture = this.#gesture
    this.#gesture = null
    if (!gesture) return
    if (gesture.phase === GesturePhase.Pending) this.#clearHold(gesture)
    else this.#stopFrames(gesture)
  }
}
