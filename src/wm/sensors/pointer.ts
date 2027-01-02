import { WindowKind, type ResizeEdgeValue, type WindowKindValue } from '../contract'
import { WmCommandKind, type BeginResizeCommand, type WmCommand } from '../engine/commands'
import type { Point } from '../engine/geometry'
import type { FrameClock } from '../engine/output'
import type { ExclusiveInput } from './exclusive-input'
import { isAction, PART_CLICK, WmPart, type PartHit } from './parts'

/** Activation constraints for window drags (dnd-kit `PointerSensor` style). */
export const PointerActivation = {
  /** A mouse or pen drags a window past this distance, so clicks stay clicks. */
  MouseDistancePx: 8,
  /** Touch title-bar drags start after a hold this long… */
  TouchHoldMs: 250,
  /** …that stays within this distance of the press. */
  TouchTolerancePx: 5,
  /** A touch that never gets this far from its press is a tap. Ghostty's own limit. */
  TapSlopPx: 6,
} as const

export const PointerDomEvent = {
  PointerDown: 'pointerdown',
  PointerMove: 'pointermove',
  PointerUp: 'pointerup',
  PointerCancel: 'pointercancel',
  LostCapture: 'lostpointercapture',
  MouseDown: 'mousedown',
  Click: PART_CLICK,
  ContextMenu: 'contextmenu',
  Wheel: 'wheel',
  VisibilityChange: 'visibilitychange',
  PointerLockChange: 'pointerlockchange',
} as const

/** DOM pointer values the WM sensors read. */
export const DomPointer = {
  Touch: 'touch',
  Mouse: 'mouse',
  PrimaryButton: 0,
  /** `PointerEvent.buttons` bit for the primary button. */
  PrimaryButtonMask: 1,
  /** MouseEvent.detail on successive clicks of the same title. */
  FirstClick: 1,
  SecondClick: 2,
  HiddenVisibility: 'hidden',
} as const

const LISTENED: readonly string[] = Object.values(PointerDomEvent)
/** This document listener only shields a drag. The free desktop strip claims its own wheel input. */
const PASSIVE: ReadonlySet<string> = new Set([PointerDomEvent.Wheel])

/** What sensors need from the engine; `WmEngine` satisfies it structurally. */
export interface SensorEngine {
  run(commands: readonly WmCommand[]): void
  readonly frame: { flush(): void }
  readonly focusedId: string | null
  readonly canRunImmediately: boolean
  ownsResize(press: BeginResizeCommand): boolean
  afterRun(cleanup: () => void): void
  get(id: string): { readonly kind: WindowKindValue; readonly output: string } | undefined
}

export interface SensorTimers {
  setTimer(callback: () => void, ms: number): number
  clearTimer(handle: number): void
}

export interface DragPoint extends Point {
  readonly screenX?: number
  readonly screenY?: number
}

/** A window that follows the pointer until it is let go. */
export interface HeldWindow {
  readonly element: HTMLElement
  /** `false` once the drag ended by itself: the window closed, or the desktop changed. */
  readonly held: boolean
  /** The pointer is at `pointer` on the page. */
  move(pointer: DragPoint): void
  drop(): void
  /**
   * The release was missed: keeps a single-desktop floating move where it was last held, and puts
   * the rest back.
   */
  settle(): void
  /** Gives up: the window goes back to its place. */
  putBack(): void
}

/** The windows on screen, as the pointer moves them. */
export interface PointerWindows {
  hit(target: EventTarget | null): PartHit | null
  draggable(id: string): boolean
  /**
   * Picks up the window under the original registration at `press`, now at `pointer`; `null`
   * when it can't move where it is.
   */
  lift(
    hit: PartHit,
    press: Point,
    pointer: DragPoint,
    stillPressed: () => boolean,
  ): HeldWindow | null
  /** The pointer is down in window `id`: what is under it stays there until `released`. */
  pressed(id: string): void
  /** The pointer is up, or the browser took it to pan with (`panned`). */
  released(panned: boolean): void
}

export interface PointerSensorOptions {
  readonly exclusive: ExclusiveInput
  readonly engine: SensorEngine
  readonly runUserCommands: SensorEngine['run']
  readonly windows: PointerWindows
  readonly clock: FrameClock
  readonly timers: SensorTimers
}

interface CaptureTarget {
  setPointerCapture?(pointerId: number): void
  hasPointerCapture?(pointerId: number): boolean
  releasePointerCapture?(pointerId: number): void
}

/** A pending wait across the current rendering step for a mouse release after capture loss. */
interface ReleaseWait {
  frame: number | null
}

const GesturePhase = {
  /** Pressed where a drag can start. */
  Pending: 'pending',
  /** A window is held. */
  Held: 'held',
  Resize: 'resize',
} as const

/** What makes a pending press a drag. */
const DragStart = {
  Distance: 'distance',
  Hold: 'hold',
} as const

type DragStartValue = (typeof DragStart)[keyof typeof DragStart]

interface PendingGesture {
  readonly phase: typeof GesturePhase.Pending
  readonly pointerId: number
  readonly hit: PartHit
  readonly press: Point
  readonly start: DragStartValue
  /** A touch stays with what it pressed; a mouse or pen goes to the window it holds. */
  readonly touch: boolean
  holdTimer: number | null
}

interface HeldGesture {
  readonly phase: typeof GesturePhase.Held
  readonly pointerId: number
  readonly windowId: string
  readonly window: HeldWindow
  releaseWait: ReleaseWait | null
}

interface ResizeGesture {
  readonly phase: typeof GesturePhase.Resize
  readonly pointerId: number
  readonly windowId: string
  readonly begin: BeginResizeCommand
  releaseWait: ReleaseWait | null
  lastX: number
  lastY: number
  dx: number
  dy: number
  frame: number | null
}

type Gesture = PendingGesture | HeldGesture | ResizeGesture

/** A press that the window manager took, with Alt+Shift or for a drag. No app hears of it. */
interface Grab {
  readonly pointerId: number
  /** Capture can outlive the drag while its release is being dispatched. */
  capture: CaptureTarget | null
  /** Some button is down. Once none is, only a click is left to come. */
  down: boolean
}

/** The primary pointer, where this document saw it last and where it was pressed. */
interface TrackedPointer {
  readonly pointerId: number
  readonly touch: boolean
  readonly press: Point
  /** Only a press observed by this binding can activate its retained frame part. */
  hit: PartHit | null
  /** Where a finger was pressed. An element in here can capture it. */
  readonly path: readonly CaptureTarget[]
  at: Point
  down: boolean
  /** It has stayed where it was pressed, and no other finger came down. */
  still: boolean
}

/** A captured finger ends here, wherever it comes up. Another page can get that of a mouse or pen. */
function isHeldFinger({ down, touch, path, pointerId }: TrackedPointer): boolean {
  return down && touch && path.some((target) => target.hasPointerCapture?.(pointerId))
}

function isPrimaryPress(event: PointerEvent): boolean {
  return event.button === DomPointer.PrimaryButton && event.isPrimary
}

function isTouch(event: PointerEvent): boolean {
  return event.pointerType === DomPointer.Touch
}

/** What a pointermove or pointerup says about the primary button. */
const Primary = {
  Down: 'down',
  /** It comes up with this event, where the pointer is. */
  Released: 'released',
  /** It is up, and this document saw no release (an uncaptured pointer outside the viewport). */
  Up: 'up',
} as const

type PrimaryValue = (typeof Primary)[keyof typeof Primary]

/**
 * While another button is down, a release is a pointermove. An earlier WebKit sent a pointerup, but
 * 27.2 does not. So the buttons decide first, and not the type of the event. A pointerup that leaves the
 * primary one up is its release whatever `button` says: Firefox on a Mac calls it the right button
 * while Ctrl is down.
 */
function primaryIn(event: PointerEvent): PrimaryValue {
  if ((event.buttons & DomPointer.PrimaryButtonMask) !== 0) return Primary.Down
  if (event.type === PointerDomEvent.PointerUp) return Primary.Released
  if (event.buttons === 0) return Primary.Up
  return event.button === DomPointer.PrimaryButton ? Primary.Released : Primary.Up
}

/**
 * Another button goes down while the primary one is. That is a pointermove. In an earlier WebKit it
 * was a pointerdown once another button had come up, but not in 27.2.
 */
function isSecondButton(event: PointerEvent): boolean {
  return event.button !== DomPointer.PrimaryButton && primaryIn(event) === Primary.Down
}

/** Alt+Shift drags a window from anywhere in it. */
function isDragChord({ altKey, shiftKey, ctrlKey, metaKey }: PointerEvent): boolean {
  return altKey && shiftKey && !ctrlKey && !metaKey
}

function pointOf({ clientX, clientY }: PointerEvent): Point {
  return { x: clientX, y: clientY }
}

function dragPoint(event: PointerEvent): DragPoint {
  const { clientX: x, clientY: y } = event
  if (event.pointerType !== DomPointer.Mouse) return { x, y }
  return { x, y, screenX: event.screenX, screenY: event.screenY }
}

function distance(from: Point, to: Point): number {
  return Math.hypot(to.x - from.x, to.y - from.y)
}

function focuses(command: WmCommand): boolean {
  return command.kind === WmCommandKind.Focus
}

/**
 * Everything a pointer does to the windows of one document: focus on press, window drags with
 * activation constraints, edge resizes with rAF-coalesced deltas flushed in the same frame, and
 * programmatic `adopt()` for client-initiated moves and resizes. It is the one place where a drag
 * of a window starts, and the window itself knows how it is drawn and where it would go.
 */
export class PointerSensor implements EventListenerObject {
  readonly #doc: Document
  readonly #engine: SensorEngine
  readonly #runUserCommands: SensorEngine['run']
  readonly #exclusive: ExclusiveInput
  readonly #windows: PointerWindows
  readonly #clock: FrameClock
  readonly #timers: SensorTimers
  #gesture: Gesture | null = null
  #tracked: TrackedPointer | null = null
  /** The pointer that is down in a window. */
  #pressed: number | null = null
  #grab: Grab | null = null
  #suppressClickIn: string | null = null
  /** Clicks this binding admitted in capture, keyed by the part that can act on them. */
  #clicks = new WeakMap<PartHit, MouseEvent>()
  #disposed = false

  constructor(doc: Document, options: PointerSensorOptions, signal: AbortSignal) {
    this.#doc = doc
    this.#engine = options.engine
    this.#runUserCommands = options.runUserCommands
    this.#exclusive = options.exclusive
    this.#windows = options.windows
    this.#clock = options.clock
    this.#timers = options.timers
    if (signal.aborted) {
      this.#disposed = true
      return
    }
    for (const type of LISTENED) {
      doc.addEventListener(type, this, { capture: true, passive: PASSIVE.has(type), signal })
    }
    doc.addEventListener(PointerDomEvent.PointerUp, (event) => this.#onTap(event), { signal })
    signal.addEventListener('abort', () => this.#dispose(), { once: true })
  }

  /** A window is held or resized. */
  get active(): boolean {
    const gesture = this.#gesture
    if (gesture?.phase === GesturePhase.Held) return gesture.window.held
    return gesture?.phase === GesturePhase.Resize
  }

  /** Unlike Escape, a handoff will not see the rest of the press or its click. */
  suspend(): void {
    this.#releaseCapture()
    this.#grab = null
    this.#tracked = null
    this.#clicks = new WeakMap()
    this.cancel()
    if (this.#pressed !== null) this.#release(this.#pressed, false)
  }

  handleEvent(event: Event): void {
    if (this.#exclusive.active) return
    switch (event.type) {
      case PointerDomEvent.PointerDown:
        return this.#onDown(event as PointerEvent)
      case PointerDomEvent.PointerMove:
        return this.#onMove(event as PointerEvent)
      case PointerDomEvent.PointerUp:
        return this.#onUp(event as PointerEvent)
      case PointerDomEvent.LostCapture:
        return this.#lostCapture(event as PointerEvent)
      case PointerDomEvent.PointerCancel:
        return this.#onCancel(event as PointerEvent)
      case PointerDomEvent.MouseDown:
        return this.#onMouseDown(event)
      case PointerDomEvent.Click:
        return this.#onClick(event as MouseEvent)
      case PointerDomEvent.ContextMenu:
        return this.#onContextMenu(event)
      case PointerDomEvent.Wheel:
        return this.#onWheel(event)
      case PointerDomEvent.VisibilityChange:
        if (this.#doc.visibilityState === DomPointer.HiddenVisibility) this.#hide()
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

  /** Another tab can get the release, even of a finger. */
  #hide(): void {
    if (this.#tracked) this.#tracked.down = false
    this.cancel()
  }

  /** Cancels the current gesture; returns whether a window was held or resized. */
  cancel(): boolean {
    const gesture = this.#gesture
    if (!gesture) return false
    const { active } = this
    this.#gesture = null
    if (gesture.phase === GesturePhase.Pending) {
      this.#clearHold(gesture)
      return false
    }
    const lost = gesture.releaseWait !== null ? this.#grab : null
    if (gesture.phase === GesturePhase.Held) {
      this.#cancelReleaseCheck(gesture)
      this.#suppressClickIn = gesture.windowId
      gesture.window.putBack()
    } else {
      this.#stopFrames(gesture)
      this.#cancelResize(gesture)
    }
    this.#freeLostGrab(lost)
    return active
  }

  /** A host callback can start another press with the same pointer ID while the old one ends. */
  #freeLostGrab(lost: Grab | null): void {
    if (!lost || this.#grab !== lost) return
    this.#grab = null
    this.#release(lost.pointerId, false)
  }

  /**
   * Starts a move (`edge === null`) or resize on the pointer this document saw last, if its
   * primary button is still down. Used for `xdg_toplevel.move`/`resize` requests. A move starts
   * like any other: once the pointer is far enough from where it was pressed.
   */
  adopt(windowId: string, edge: ResizeEdgeValue | null): boolean {
    const tracked = this.#tracked
    if (
      this.#disposed ||
      this.#exclusive.active ||
      this.#locked ||
      !tracked?.down ||
      tracked.hit?.part !== WmPart.Body ||
      tracked.hit.windowId !== windowId ||
      this.#windows.hit(tracked.hit.element) !== tracked.hit ||
      this.#gesture
    )
      return false
    if (edge !== null) {
      if (!this.#engine.canRunImmediately) return false
      const begin = { kind: WmCommandKind.BeginResize, id: windowId, edge }
      return this.#beginResize(begin, [], tracked.pointerId, tracked.at, tracked.hit.element)
    }
    if (!this.#windows.draggable(windowId)) return false
    const { pointerId, press, touch, at, hit } = tracked
    const pending = this.#pend({ pointerId, hit, press, touch, start: DragStart.Distance })
    this.#checkDistance(pending, at)
    // The client gives up capture even before pickup. An already lifted mouse has the frame.
    const gesture = this.#gestureOf(pointerId)
    if (!gesture) return false
    if (gesture === pending || touch) this.#capture(hit.element, pointerId)
    return this.#gesture === gesture
  }

  /** The last pointer this document saw is pressed. */
  get pointerDown(): boolean {
    return this.#tracked?.down ?? false
  }

  /**
   * Remembers the primary pointer for `adopt()`. Other touches never replace it, and a mouse or pen
   * replaces a held finger only by pressing.
   */
  #track(event: PointerEvent, down: boolean, hit?: PartHit | null): void {
    const before = this.#tracked
    if (!event.isPrimary) {
      if (before) before.still = false
      return
    }
    const { pointerId } = event
    const at = pointOf(event)
    const start = event.type === PointerDomEvent.PointerDown
    const other = before?.pointerId !== pointerId
    if (!start && other && before && isHeldFinger(before)) return
    if (!start && before?.pointerId === pointerId) {
      before.at = at
      before.still &&= distance(before.press, at) < PointerActivation.TapSlopPx
      before.down &&= down
      return
    }
    const touch = isTouch(event)
    this.#tracked = {
      pointerId,
      touch,
      at,
      press: at,
      down: start && down,
      still: start,
      hit: down ? (hit ?? null) : null,
      path: start && touch ? (event.composedPath() as CaptureTarget[]) : [],
    }
  }

  #onDown(event: PointerEvent): void {
    if (this.#awaitingRelease(event.pointerId)) {
      const previous = this.#tracked
      this.#lose(event.pointerId)
      if (this.#disposed || this.#tracked !== previous || this.#gesture) return
    }
    // A fresh primary press also retires a missed release without a capture-loss event.
    if (isPrimaryPress(event) && this.#gestureOf(event.pointerId)) {
      const tracked = this.#tracked
      this.#releaseCapture()
      this.#lose(event.pointerId)
      if (this.#disposed || this.#tracked !== tracked || this.#gesture) return
      this.#release(event.pointerId, false)
      if (this.#disposed || this.#tracked !== tracked || this.#gesture) return
    }
    if (isSecondButton(event)) {
      if (this.#grab?.pointerId === event.pointerId) event.stopPropagation()
      return
    }
    const hit = this.#windows.hit(event.target)
    this.#track(event, event.button === DomPointer.PrimaryButton, hit)
    this.#suppressClickIn = null
    // One that another pointer still holds down goes on.
    if (!this.#grab?.down || this.#grab.pointerId === event.pointerId) this.#grab = null
    if (!hit || hit.part === WmPart.Control) return
    if (isAction(hit.part)) {
      event.preventDefault()
      return
    }
    const kind = this.#engine.get(hit.windowId)?.kind
    if (kind === undefined) return
    const grabs = this.#grabs(event, hit)
    if (grabs) this.#startGrab(event)
    const chrome = hit.part === WmPart.Title || hit.part === WmPart.Edge
    if (chrome) event.preventDefault()
    const touch = isTouch(event)
    const starts = this.#gesture === null && isPrimaryPress(event) && !this.#locked
    const resizes = starts && !grabs && hit.part === WmPart.Edge
    if (isPrimaryPress(event)) this.#press(event.pointerId, hit.windowId)
    const commands: WmCommand[] = []
    // A terminal is picked by a finished tap (`#onTap`), so Ghostty keeps tap and scroll ownership.
    // A resize grip is neither, so it picks the window for any pointer.
    if (!touch || resizes || kind !== WindowKind.Terminal) {
      commands.push({ kind: WmCommandKind.Focus, id: hit.windowId })
    }
    if (resizes) {
      const begin = { kind: WmCommandKind.BeginResize, id: hit.windowId, edge: hit.edge }
      this.#beginResize(begin, commands, event.pointerId, pointOf(event), hit.element)
      return
    }
    const tracked = this.#tracked
    if (commands.length > 0) this.#run(commands)
    if (this.#disposed || !starts || (!grabs && hit.part !== WmPart.Title)) return
    if (this.#tracked !== tracked || !tracked?.down || this.#gesture) return
    const { pointerId } = event
    const press = pointOf(event)
    const start = touch ? DragStart.Hold : DragStart.Distance
    this.#pend({ pointerId, hit, press, touch, start })
  }

  /** Alt+Shift takes a window by any part of it, where it can be dragged. */
  #grabs(event: PointerEvent, hit: PartHit): boolean {
    if (!isDragChord(event) || isTouch(event) || !isPrimaryPress(event)) return false
    return !this.#locked && this.#gesture === null && this.#windows.draggable(hit.windowId)
  }

  /** Keeps a press, and all the pointer does until it is up, from the app under it. */
  #startGrab(event: PointerEvent): void {
    this.#grab = { pointerId: event.pointerId, down: true, capture: null }
    event.preventDefault()
    event.stopPropagation()
  }

  /**
   * Whether a mousedown or click is one that the grab leads to. Neither says which pointer it is
   * from, but it comes right after that one's.
   */
  get #fromGrab(): boolean {
    return this.#grab !== null && this.#grab.pointerId === this.#tracked?.pointerId
  }

  /** The pointer is down in a window. While one drags or resizes, no other takes its place. */
  #press(pointerId: number, windowId: string): void {
    if (this.#gesture && this.#gesture.pointerId !== pointerId) return
    this.#pressed = pointerId
    this.#windows.pressed(windowId)
  }

  #release(pointerId: number, panned: boolean): void {
    if (this.#pressed !== pointerId) return
    this.#pressed = null
    this.#windows.released(panned)
  }

  #pend(press: Omit<PendingGesture, 'phase' | 'holdTimer'>): PendingGesture {
    const gesture: PendingGesture = { phase: GesturePhase.Pending, ...press, holdTimer: null }
    this.#gesture = gesture
    if (gesture.start === DragStart.Distance) return gesture
    gesture.holdTimer = this.#timers.setTimer(() => {
      gesture.holdTimer = null
      if (this.#gesture === gesture) this.#lift(gesture, this.#tracked?.at ?? gesture.press)
    }, PointerActivation.TouchHoldMs)
    return gesture
  }

  /** The press is a drag: the window follows the pointer from now on. */
  #lift({ pointerId, hit, press, touch }: PendingGesture, at: Point): void {
    this.#gesture = null
    if (this.#windows.hit(hit.element) !== hit) return
    const tracked = this.#tracked
    const pressed = this.#pressed
    // Both sampling the desktops and reporting pickup can replace this press.
    const stillPressed = () =>
      !this.#disposed && this.#tracked === tracked && this.#pressed === pressed && !this.#gesture
    const window = this.#windows.lift(hit, press, at, stillPressed)
    if (!window?.held || this.#disposed) return
    if (!stillPressed() || this.#windows.hit(hit.element) !== hit) return window.putBack()
    this.#gesture = {
      phase: GesturePhase.Held,
      pointerId,
      windowId: hit.windowId,
      window,
      releaseWait: null,
    }
    if (!touch) this.#capture(window.element, pointerId)
  }

  /**
   * Takes the pointer's events wherever it goes, until every button is up. Chromium and WebKit end a
   * capture as soon as one of them is, so the grab keeps the rest from the apps.
   */
  #capture(target: CaptureTarget, pointerId: number): void {
    this.#grab = { pointerId, down: true, capture: target }
    if (typeof target.setPointerCapture !== 'function') return
    try {
      target.setPointerCapture(pointerId)
    } catch {
      // The pointer is gone (released before activation): nothing will end this gesture.
      this.#grab = null
      this.cancel()
    }
  }

  /** A focus effect may flush the first resizing frame and retire this press inside run(). */
  #beginResize(
    begin: BeginResizeCommand,
    commands: WmCommand[],
    pointerId: number,
    { x, y }: Point,
    capture: CaptureTarget,
  ): boolean {
    const gesture: ResizeGesture = {
      phase: GesturePhase.Resize,
      pointerId,
      windowId: begin.id,
      begin,
      releaseWait: null,
      lastX: x,
      lastY: y,
      dx: 0,
      dy: 0,
      frame: null,
    }
    this.#gesture = gesture
    commands.push(begin)
    this.#run(commands)
    // A focus callback can queue the begin command for the engine's follow-up pass.
    this.#engine.afterRun(() => {
      if (!this.#engine.ownsResize(begin)) {
        if (this.#gesture === gesture) this.#gesture = null
        return
      }
      if (this.#gesture !== gesture) return this.#cancelResize(gesture)
      this.#capture(capture, pointerId)
    })
    return this.#gesture === gesture
  }

  #cancelResize({ begin }: ResizeGesture): void {
    const engine = this.#engine
    engine.afterRun(() => {
      if (!engine.ownsResize(begin)) return
      engine.run([{ kind: WmCommandKind.CancelInteraction }])
      engine.frame.flush()
    })
  }

  /**
   * Chromium can lose mouse capture on a rAF-aligned final move, with no buttons reported, just
   * before `pointerup`. Wait past the current rendering step so the release can arrive after the
   * frame commits; otherwise settle a floating move or resize where it was last pressed and put
   * other drags back.
   */
  #lostCapture(event: PointerEvent): void {
    if (event.pointerType !== DomPointer.Mouse || event.buttons !== 0) return
    const gesture = this.#gestureOf(event.pointerId)
    if (!gesture || gesture.phase === GesturePhase.Pending || gesture.releaseWait !== null) return
    if (this.#grab?.pointerId !== event.pointerId || !this.#grab.capture) return
    if (this.#grab.capture !== event.target) return
    if (gesture.phase === GesturePhase.Held && event.target !== gesture.window.element) return
    this.#armReleaseCheck(gesture, event)
  }

  /**
   * If capture was still pending when a buttonless mouse move arrived, Blink discards it without
   * firing `lostpointercapture`. Wait for the trailing release just as after capture loss.
   */
  #droppedPendingCapture(event: PointerEvent): boolean {
    if (event.pointerType !== DomPointer.Mouse || event.buttons !== 0) return false
    const gesture = this.#gestureOf(event.pointerId)
    if (!gesture || gesture.phase === GesturePhase.Pending || gesture.releaseWait !== null) {
      return false
    }
    const capture = this.#grab?.pointerId === event.pointerId ? this.#grab.capture : null
    if (!capture || typeof capture.hasPointerCapture !== 'function') return false
    if (capture.hasPointerCapture(event.pointerId)) return false
    this.#armReleaseCheck(gesture, event)
    return true
  }

  #armReleaseCheck(gesture: HeldGesture | ResizeGesture, event: PointerEvent): void {
    if (gesture.phase === GesturePhase.Resize) this.#cancelDeltaFrame(gesture)
    this.#track(event, false)
    const wait: ReleaseWait = { frame: null }
    gesture.releaseWait = wait
    wait.frame = this.#clock.requestFrame(() => this.#stepReleaseCheck(gesture, wait))
  }

  /** First frame finishes the rendering step that dispatched rAF-aligned input. */
  #stepReleaseCheck(gesture: HeldGesture | ResizeGesture, wait: ReleaseWait): void {
    wait.frame = null
    if (this.#gesture !== gesture || gesture.releaseWait !== wait || this.#disposed) return
    wait.frame = this.#clock.requestFrame(() => this.#expireReleaseCheck(gesture, wait))
  }

  #expireReleaseCheck(gesture: HeldGesture | ResizeGesture, wait: ReleaseWait): void {
    wait.frame = null
    if (this.#gesture !== gesture || gesture.releaseWait !== wait || this.#disposed) return
    this.#lose(gesture.pointerId)
  }

  #awaitingRelease(pointerId: number): boolean {
    const gesture = this.#gestureOf(pointerId)
    return (
      gesture !== null && gesture.phase !== GesturePhase.Pending && gesture.releaseWait !== null
    )
  }

  #cancelReleaseCheck(gesture: HeldGesture | ResizeGesture): void {
    const wait = gesture.releaseWait
    if (!wait) return
    gesture.releaseWait = null
    if (wait.frame !== null) this.#clock.cancelFrame(wait.frame)
  }

  #onMove(event: PointerEvent): void {
    if (this.#awaitingRelease(event.pointerId) && primaryIn(event) === Primary.Up) {
      event.stopPropagation()
      return
    }
    if (this.#droppedPendingCapture(event)) {
      event.stopPropagation()
      return
    }
    this.#keepGrabbed(event)
    this.#follow(event)
  }

  #onUp(event: PointerEvent): void {
    const grab = this.#grab
    this.#follow(event)
    // Another button coming up can activate a drag. A final release can start a new press.
    if (grab?.pointerId !== event.pointerId && this.#grab?.pointerId !== event.pointerId) return
    event.stopPropagation()
    if (!grab || this.#grab !== grab) return
    // Its click is the window manager's too, and comes after this.
    grab.down = event.buttons !== 0
    if (!grab.down) this.#releaseCapture()
  }

  /** The app under a grab hears of no move, until one with every button up says that it is over. */
  #keepGrabbed(event: PointerEvent): void {
    if (this.#grab?.pointerId !== event.pointerId) return
    if (this.#grab.down) event.stopPropagation()
    if (event.buttons !== 0) return
    this.#releaseCapture()
    this.#grab = null
  }

  /**
   * A finished tap picks its terminal, even one that already has the focus of its document. This
   * comes after Ghostty has read the tap, because the pick can move what is under the finger.
   */
  #onTap(event: PointerEvent): void {
    if (this.#exclusive.active) return
    const tracked = this.#tracked
    if (!isTouch(event) || tracked?.pointerId !== event.pointerId || !tracked.still) return
    const hit = this.#windows.hit(event.target)
    if (hit?.part !== WmPart.Body || tracked.hit !== hit) return
    if (this.#engine.get(hit.windowId)?.kind !== WindowKind.Terminal) return
    // Ghostty may have moved the focus on the same tap, which picked the window already.
    if (this.#engine.focusedId === hit.windowId) return
    this.#run([{ kind: WmCommandKind.Focus, id: hit.windowId }])
  }

  /** A gesture goes on until the primary button is up, whatever the others do. */
  #follow(event: PointerEvent): void {
    const { pointerId } = event
    const primary = primaryIn(event)
    this.#track(event, primary === Primary.Down)
    if (primary === Primary.Down) {
      this.#advance(event)
      return
    }
    // Publishing the final frame can start another press with this pointer ID.
    const press = this.#tracked
    if (primary === Primary.Released) this.#finish(event)
    else this.#lose(pointerId)
    if (this.#tracked === press) this.#release(pointerId, false)
  }

  #gestureOf(pointerId: number): Gesture | null {
    return this.#gesture?.pointerId === pointerId ? this.#gesture : null
  }

  #advance(event: PointerEvent): void {
    const gesture = this.#gestureOf(event.pointerId)
    if (!gesture) return
    if (gesture.phase !== GesturePhase.Pending && gesture.releaseWait !== null) {
      this.#cancelReleaseCheck(gesture)
    }
    switch (gesture.phase) {
      case GesturePhase.Pending:
        this.#checkActivation(gesture, dragPoint(event))
        return
      case GesturePhase.Held:
        gesture.window.move(dragPoint(event))
        return
      case GesturePhase.Resize:
        this.#stretch(gesture, event)
        this.#schedule(gesture)
        return
    }
  }

  /** The button came up here: a held window drops, and a press that never became a drag is over. */
  #finish(event: PointerEvent): void {
    const gesture = this.#gestureOf(event.pointerId)
    this.#endOver(event.pointerId)
    if (gesture !== this.#gestureOf(event.pointerId)) return
    const ended = gesture?.phase === GesturePhase.Resize ? this.#finishResize(gesture, event) : []
    const commands = ended.concat(this.#touchTitleFocus(event))
    if (commands.length > 0) this.#run(commands)
    if (this.#gesture !== gesture) return
    if (gesture?.phase === GesturePhase.Pending) this.cancel()
    if (gesture?.phase === GesturePhase.Held) this.#drop(gesture, event)
  }

  /**
   * The button came up without a release event. A floating move or resize ends where it was last
   * pressed; the rest is given up.
   */
  #lose(pointerId: number): void {
    const gesture = this.#gestureOf(pointerId)
    if (!gesture) return
    if (gesture.phase === GesturePhase.Pending) {
      this.cancel()
      return
    }
    const lost = gesture.releaseWait !== null ? this.#grab : null
    if (gesture.phase === GesturePhase.Held) {
      this.#settleHeld(gesture)
      this.#freeLostGrab(lost)
      return
    }
    this.#run(this.#finishResize(gesture))
    this.#freeLostGrab(lost)
  }

  #settleHeld(gesture: HeldGesture): void {
    this.#endOver(gesture.pointerId)
    if (this.#gesture !== gesture) return
    this.#cancelReleaseCheck(gesture)
    const { window, windowId } = gesture
    this.#gesture = null
    this.#suppressClickIn = windowId
    this.#releaseCapture()
    window.settle()
  }

  #checkActivation(gesture: PendingGesture, at: Point): void {
    if (gesture.start === DragStart.Distance) {
      this.#checkDistance(gesture, at)
      return
    }
    if (distance(gesture.press, at) > PointerActivation.TouchTolerancePx) this.cancel()
  }

  #checkDistance(gesture: PendingGesture, at: Point): void {
    if (distance(gesture.press, at) < PointerActivation.MouseDistancePx) return
    this.#lift(gesture, at)
  }

  #stretch(gesture: ResizeGesture, event: PointerEvent): void {
    gesture.dx += event.clientX - gesture.lastX
    gesture.dy += event.clientY - gesture.lastY
    gesture.lastX = event.clientX
    gesture.lastY = event.clientY
  }

  #schedule(gesture: ResizeGesture): void {
    if (gesture.frame !== null || (gesture.dx === 0 && gesture.dy === 0)) return
    gesture.frame = this.#clock.requestFrame(() => {
      gesture.frame = null
      if (this.#gesture !== gesture || this.#disposed) return
      const commands = this.#takeDelta(gesture)
      if (commands.length > 0) this.#run(commands)
    })
  }

  #takeDelta(gesture: ResizeGesture): WmCommand[] {
    if (!this.#engine.ownsResize(gesture.begin) || (gesture.dx === 0 && gesture.dy === 0)) return []
    const delta: WmCommand = { kind: WmCommandKind.PointerDelta, dx: gesture.dx, dy: gesture.dy }
    gesture.dx = 0
    gesture.dy = 0
    return [delta]
  }

  /** Nothing is left to drop of a drag that ended by itself while `pointerId` was down. */
  #endOver(pointerId: number): void {
    const gesture = this.#gestureOf(pointerId)
    if (gesture?.phase !== GesturePhase.Held) return
    // A popup can flush pending placement on release. Apply that frame while it can still
    // update or cancel the drag, before choosing a drop and starting its landing.
    this.#engine.frame.flush()
    if (this.#gesture === gesture && !gesture.window.held) this.cancel()
  }

  /**
   * Terminals take touch focus from their title bar on pointerup, not pointerdown. The end of a
   * drag that was over before is not a tap.
   */
  #touchTitleFocus(event: PointerEvent): WmCommand[] {
    if (!isTouch(event) || this.#pressed !== event.pointerId) return []
    const hit = this.#windows.hit(event.target)
    if (hit?.part !== WmPart.Title || this.#tracked?.hit !== hit) return []
    if (this.#suppressClickIn === hit.windowId) return []
    if (this.#engine.get(hit.windowId)?.kind !== WindowKind.Terminal) return []
    return [{ kind: WmCommandKind.Focus, id: hit.windowId }]
  }

  #drop(gesture: HeldGesture, event: PointerEvent): void {
    this.#cancelReleaseCheck(gesture)
    const { window, windowId } = gesture
    this.#gesture = null
    this.#suppressClickIn = windowId
    if (event.buttons === 0) this.#releaseCapture()
    window.move(dragPoint(event))
    window.drop()
  }

  /** Ends a resize: the last coalesced delta and the end land in one solve. */
  #finishResize(gesture: ResizeGesture, release?: PointerEvent): WmCommand[] {
    this.#gesture = null
    this.#stopFrames(gesture)
    if (!this.#engine.ownsResize(gesture.begin)) return []
    if (release) this.#stretch(gesture, release)
    this.#suppressClickIn = gesture.windowId
    return this.#takeDelta(gesture).concat({ kind: WmCommandKind.EndInteraction })
  }

  #onCancel(event: PointerEvent): void {
    const { pointerId } = event
    const grab = this.#grab
    if (grab?.pointerId === pointerId) event.stopPropagation()
    if (this.#tracked?.pointerId === pointerId) this.#tracked = null
    if (this.#gestureOf(pointerId)) this.cancel()
    if (this.#grab !== grab) return
    this.#release(pointerId, true)
    if (grab?.pointerId !== pointerId || this.#grab !== grab) return
    this.#releaseCapture()
    this.#grab = null
  }

  /** Padding is the body itself or its direct terminal mount. */
  #isPadding(event: Event, hit: PartHit): boolean {
    if (hit.part !== WmPart.Body) return false
    const target = event.target as Node
    if (target !== hit.element && target.parentElement !== hit.element) return false
    return this.#engine.get(hit.windowId)?.kind === WindowKind.Terminal
  }

  #onMouseDown(event: Event): void {
    const hit = this.#windows.hit(event.target)
    if (!hit) return
    const chrome = hit.part === WmPart.Title || hit.part === WmPart.Edge
    // Compatibility mousedown on chrome or terminal padding must not blur the focused input.
    const padding = this.#isPadding(event, hit)
    const grabbed = this.#fromGrab
    if (grabbed) event.stopPropagation()
    if (chrome || isAction(hit.part) || padding || grabbed) event.preventDefault()
  }

  /** The menu that another button opens would take the pointer away from the window it holds. */
  #onContextMenu(event: Event): void {
    if (!this.#fromGrab) return
    event.preventDefault()
    event.stopPropagation()
  }

  /**
   * Pointer capture doesn't take the wheel along, so it would go to the app under the pointer. The
   * browser still scrolls the strip with it.
   */
  #onWheel(event: Event): void {
    if (this.active || this.#grab?.down) event.stopPropagation()
  }

  /**
   * The click right after a drag's pointerup is eaten, and so is that of an Alt+Shift press. A
   * keyboard click (`detail` 0) follows neither, so it always goes through, even when the drag
   * produced no click of its own.
   */
  #onClick(event: MouseEvent): void {
    const hit = this.#windows.hit(event.target)
    const grabbed = this.#fromGrab
    const suppressed = this.#suppressClickIn
    this.#suppressClickIn = null
    if (grabbed && !this.#grab?.down) this.#grab = null
    if (!hit) return
    const { detail } = event
    const pointer = detail !== 0
    // A retained button or terminal padding can still receive the previous binding's click.
    const padding = this.#isPadding(event, hit)
    const control = hit.part === WmPart.Control || isAction(hit.part)
    const pressed = this.#tracked?.hit === hit
    const missed = (control || padding) && !pressed
    if (pointer && this.#tracked) this.#tracked.hit = null
    if (pointer && (grabbed || suppressed === hit.windowId || missed)) {
      event.preventDefault()
      event.stopPropagation()
      return
    }
    if (control) this.#clicks.set(hit, event)
    if (hit.part === WmPart.Title && pressed) {
      const first = this.#clicks.get(hit)
      if (detail === DomPointer.FirstClick || first?.detail === DomPointer.FirstClick) {
        this.#clicks.set(hit, event)
      }
    }
    if (padding) this.#run([{ kind: WmCommandKind.Focus, id: hit.windowId }])
  }

  /** The host can replace the binding between document capture and activation. */
  takeActivation(event: MouseEvent, hit: PartHit): boolean {
    const click = this.#clicks.get(hit)
    this.#clicks.delete(hit)
    if (hit.part === WmPart.Title) return click?.detail === DomPointer.SecondClick
    return click === event
  }

  #run(commands: readonly WmCommand[]): void {
    if (this.#disposed) return
    if (commands.some(focuses)) this.#runUserCommands(commands)
    else this.#engine.run(commands)
    this.#engine.frame.flush()
  }

  #clearHold(gesture: PendingGesture): void {
    if (gesture.holdTimer === null) return
    this.#timers.clearTimer(gesture.holdTimer)
    gesture.holdTimer = null
  }

  #cancelDeltaFrame(gesture: ResizeGesture): void {
    if (gesture.frame !== null) {
      this.#clock.cancelFrame(gesture.frame)
      gesture.frame = null
    }
  }

  #stopFrames(gesture: ResizeGesture): void {
    this.#cancelDeltaFrame(gesture)
    this.#cancelReleaseCheck(gesture)
    this.#releaseCapture()
  }

  #releaseCapture(): void {
    const grab = this.#grab
    if (!grab?.capture) return
    const { capture, pointerId } = grab
    grab.capture = null
    try {
      capture.releasePointerCapture?.(pointerId)
    } catch {
      // Capture was already released with the pointer.
    }
  }

  #dispose(): void {
    this.#disposed = true
    const gesture = this.#gesture
    this.#gesture = null
    if (gesture?.phase === GesturePhase.Pending) this.#clearHold(gesture)
    if (gesture?.phase === GesturePhase.Held) this.#cancelReleaseCheck(gesture)
    if (gesture?.phase !== GesturePhase.Resize) return this.#releaseCapture()
    this.#stopFrames(gesture)
    this.#cancelResize(gesture)
  }
}
