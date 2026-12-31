import type { RelativeMotion } from './pointer-constraints'
import { eventMicroseconds } from './pointer-lock'
import { WlPointerAxis, WlPointerAxisSource, WlPointerButtonState } from './protocol/enums'
import type { SurfaceHit } from './tree/surface-tree'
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
const MAX_PROTOCOL_TOUCH_ID = 0x7fff_ffff

const PointerEventName = {
  Over: 'pointerover',
  Move: 'pointermove',
  Down: 'pointerdown',
  Up: 'pointerup',
  Cancel: 'pointercancel',
  Leave: 'pointerleave',
  Wheel: 'wheel',
  PageHide: 'pagehide',
  Blur: 'blur',
} as const

function isLiveDocument(doc: Document, hiding: WeakSet<Document>): boolean {
  if (hiding.has(doc)) return false
  const view = doc.defaultView
  if (!view || view.closed) return false
  return !('document' in view) || view.document === doc
}

/**
 * Owns document liveness and the single `pagehide` watcher per bound desktop document across
 * IME, touch contacts, pointer roots and document clipboard listeners.
 */
export class DocumentLifecycle {
  readonly #onHide: (doc: Document) => void
  readonly #hidingDocs: WeakSet<Document>
  readonly #watchers = new Map<Document, AbortController>()
  #disposed = false

  constructor(onHide: (doc: Document) => void, hidingDocs = new WeakSet<Document>()) {
    this.#onHide = onHide
    this.#hidingDocs = hidingDocs
  }

  readonly isLive = (doc: Document): boolean => isLiveDocument(doc, this.#hidingDocs)

  watch(doc: Document): boolean {
    if (this.#disposed || !this.isLive(doc)) return false
    if (this.#watchers.has(doc)) return true
    const view = doc.defaultView
    if (!view) return false
    const watcher = new AbortController()
    this.#watchers.set(doc, watcher)
    view.addEventListener(
      PointerEventName.PageHide,
      () => {
        this.markHiding(doc)
        this.#onHide(doc)
      },
      { signal: watcher.signal, once: true },
    )
    return true
  }

  markHiding(doc: Document): void {
    this.#hidingDocs.add(doc)
    this.unwatch(doc)
  }

  unwatch(doc: Document): void {
    const watcher = this.#watchers.get(doc)
    if (!watcher) return
    this.#watchers.delete(doc)
    watcher.abort()
  }

  dispose(): void {
    this.#disposed = true
    for (const watcher of this.#watchers.values()) watcher.abort()
    this.#watchers.clear()
  }
}

type SurfacePointerEvent =
  | typeof PointerEventName.Over
  | typeof PointerEventName.Move
  | typeof PointerEventName.Down
  | typeof PointerEventName.Up
  | typeof PointerEventName.Cancel
  | typeof PointerEventName.Leave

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

function releaseCaptures(captures: readonly (readonly [HTMLElement, number])[]): void {
  for (const [element, pointerId] of captures) {
    try {
      element.releasePointerCapture(pointerId)
    } catch {
      // The browser may already have retired the pointer.
    }
  }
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

export interface LiveTouchContact {
  /** Monotonic protocol contact ID, unambiguous across documents and never reused while in flight. */
  readonly touchId: number
  /** Local browser pointer ID within `document`. */
  readonly pointerId: number
  readonly connectionGen: number
  readonly rootIncarnation: number
  readonly document: Document
  readonly hit: InputHit
  readonly input: SurfaceInput
}

const ignore = () => {}

/**
 * Seat-wide touch contact allocator and worker-reconciled cancel coordinator across all desktop
 * documents. Allocates monotonic protocol contact IDs, binds each live contact to its connection,
 * root incarnation, document lifetime and local pointer, invalidates affected captures before
 * releasing them, and blocks new touch downs on a connection while cancel admission is unresolved.
 */
export class TouchContactSeat {
  readonly #post: (message: WorkerInMessage) => void
  readonly #isDocumentLive: (doc: Document) => boolean
  readonly #contacts = new Map<number, LiveTouchContact>()
  readonly #pendingCancels = new Map<number, Map<number, readonly number[]>>()
  readonly #inFlightIds = new Set<number>()
  #nextTouchId = 1
  #nextCancelToken = 1

  constructor(
    post: (message: WorkerInMessage) => void,
    isDocumentLive: (doc: Document) => boolean,
  ) {
    this.#post = post
    this.#isDocumentLive = isDocumentLive
  }

  isBlocked(connectionGen: number): boolean {
    return (this.#pendingCancels.get(connectionGen)?.size ?? 0) > 0
  }

  allocate(
    input: SurfaceInput,
    pointerId: number,
    hit: InputHit,
    surfaces: InputSurfaces,
    doc: Document,
  ): LiveTouchContact | null {
    if (this.isBlocked(surfaces.connectionGen) || !this.#isDocumentLive(doc)) {
      return null
    }
    const touchId = this.#allocateTouchId()
    const contact: LiveTouchContact = {
      touchId,
      pointerId,
      connectionGen: surfaces.connectionGen,
      rootIncarnation: surfaces.rootIncarnation,
      document: doc,
      hit,
      input,
    }
    this.#contacts.set(touchId, contact)
    return contact
  }

  endContact(contact: LiveTouchContact): boolean {
    if (this.#contacts.get(contact.touchId) !== contact) return false
    this.#contacts.delete(contact.touchId)
    return true
  }

  loseRoot(input: SurfaceInput): void {
    const affected = Array.from(this.#contacts.values()).filter((c) => c.input === input)
    this.loseContacts(affected)
  }

  loseDocument(doc: Document): void {
    const affected = Array.from(this.#contacts.values()).filter((c) => c.document === doc)
    this.loseContacts(affected)
  }

  loseContacts(contacts: readonly LiveTouchContact[]): void {
    const active = contacts.filter((c) => this.#contacts.get(c.touchId) === c)
    if (active.length === 0) return
    const captures: [HTMLElement, number][] = []
    const byConnection = new Map<number, number[]>()
    for (const contact of active) {
      this.#contacts.delete(contact.touchId)
      contact.input.dropLocalTouch(contact)
      captures.push([contact.input.element, contact.pointerId])
      const list = byConnection.get(contact.connectionGen) ?? []
      list.push(contact.touchId)
      byConnection.set(contact.connectionGen, list)
    }
    this.#postReconciledCancels(byConnection)
    releaseCaptures(captures)
  }

  /** Reconciles a worker touch-cancel reply: clears sibling contacts before unblocking. */
  settleCancel(connectionGen: number, token: number, cancelled: boolean): void {
    const pending = this.#pendingCancels.get(connectionGen)
    const drained = pending?.get(token)
    if (!pending || !drained) return
    if (cancelled) this.#invalidateConnectionContacts(connectionGen)
    pending.delete(token)
    for (const id of drained) this.#inFlightIds.delete(id)
    if (pending.size === 0) this.#pendingCancels.delete(connectionGen)
  }

  cleanupConnection(connectionGen: number): void {
    this.#invalidateConnectionContacts(connectionGen)
    const pending = this.#pendingCancels.get(connectionGen)
    if (!pending) return
    for (const ids of pending.values()) {
      for (const id of ids) this.#inFlightIds.delete(id)
    }
    this.#pendingCancels.delete(connectionGen)
  }

  resetForSuspend(): void {
    this.#contacts.clear()
    this.#pendingCancels.clear()
    this.#inFlightIds.clear()
  }

  dispose(): void {
    this.resetForSuspend()
  }

  #postReconciledCancels(byConnection: ReadonlyMap<number, readonly number[]>): void {
    for (const [connectionGen, touchIds] of byConnection) {
      const token = this.#nextCancelToken++
      const pending =
        this.#pendingCancels.get(connectionGen) ?? new Map<number, readonly number[]>()
      pending.set(token, touchIds)
      this.#pendingCancels.set(connectionGen, pending)
      for (const id of touchIds) this.#inFlightIds.add(id)
      this.#post({ type: WorkerInType.TouchCancel, connectionGen, touchIds, token })
    }
  }

  #invalidateConnectionContacts(connectionGen: number): void {
    const remaining = Array.from(this.#contacts.values()).filter(
      (contact) => contact.connectionGen === connectionGen,
    )
    if (remaining.length === 0) return
    const captures: [HTMLElement, number][] = []
    for (const contact of remaining) {
      this.#contacts.delete(contact.touchId)
      contact.input.dropLocalTouch(contact)
      captures.push([contact.input.element, contact.pointerId])
    }
    releaseCaptures(captures)
  }

  #allocateTouchId(): number {
    for (;;) {
      const candidate = this.#nextTouchId
      this.#nextTouchId = candidate >= MAX_PROTOCOL_TOUCH_ID ? 1 : candidate + 1
      if (!this.#contacts.has(candidate) && !this.#inFlightIds.has(candidate)) return candidate
    }
  }
}

/**
 * Pointer, touch and wheel input of one window or popup. It listens on the root element, because
 * the canvas under the pointer need not be the surface that takes the input: a surface with a
 * hole in its input region passes it on to the one below.
 */
export class SurfaceInput {
  readonly #element: HTMLElement
  readonly #surfaces: InputSurfaces
  readonly #post: (message: WorkerInMessage) => void
  readonly #contacts: TouchContactSeat
  /** Live touches on this root, keyed by local browser pointer ID. */
  readonly #touches = new Map<number, LiveTouchContact>()
  readonly #lifetime = new AbortController()
  #pressedPointer: number | null = null
  #remainingButtons: AbortController | null = null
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
    contacts: TouchContactSeat,
  ) {
    this.#element = element
    this.#surfaces = surfaces
    this.#post = post
    this.#awaitsPress = awaitsPress
    this.#contacts = contacts
    // The client scrolls its own content, and the browser cancels every touch that it pans with.
    element.style.touchAction = 'none'
    // `pointerover` also fires for a still pointer when the canvas under it changes.
    this.#on(
      PointerEventName.Over,
      (event) => {
        // A capture change can fire pointerover with no buttons while the drag is live.
        const held =
          isHeld(event) ||
          (event.pointerId === this.#pressedPointer && element.hasPointerCapture(event.pointerId))
        if (!held) this.#releasePointer()
        void this.#updateFocus(event, held)
      },
      ignore,
    )
    this.#on(PointerEventName.Move, this.#pointerMove, this.#touchMove)
    this.#on(PointerEventName.Down, this.#pointerDown, this.#touchDown)
    this.#on(PointerEventName.Up, this.#pointerUp, this.#touchUp)
    this.#on(PointerEventName.Cancel, this.#releasePointer, this.#touchCancel)
    this.#on(
      PointerEventName.Leave,
      (event) => {
        if (this.#remainingButtons && event.pointerId === this.#pressedPointer) return
        this.#setFocus(null)
      },
      ignore,
    )
    const signal = this.#lifetime.signal
    element.addEventListener(PointerEventName.Wheel, this.#wheel, { passive: true, signal })
    const doc = element.ownerDocument
    doc.addEventListener(
      PointerEventName.Up,
      (event) => {
        if (event.pointerId !== this.#pressedPointer) return
        if (this.#remainingButtons && !event.composedPath().includes(element)) {
          return this.#pointerUp(event)
        }
        if (!isHeld(event)) this.#releasePointer()
      },
      { capture: true, signal },
    )
    doc.addEventListener(
      PointerEventName.Cancel,
      (event) => {
        if (event.pointerId === this.#pressedPointer) this.#releasePointer()
      },
      { capture: true, signal },
    )
    doc.defaultView?.addEventListener(PointerEventName.Blur, this.#releasePointer, { signal })
  }

  get element(): HTMLElement {
    return this.#element
  }

  /** Forget every root before releasing a capture can send another DOM event. */
  static suspend(inputs: Iterable<SurfaceInput>, contacts?: TouchContactSeat): void {
    const captures: [HTMLElement, number][] = []
    for (const input of inputs) {
      for (const pointerId of input.#touches.keys()) captures.push([input.#element, pointerId])
      input.#touches.clear()
      input.#awaitsPress = true
      if (input.#pressedPointer !== null) captures.push([input.#element, input.#pressedPointer])
      input.#forgetPress()
      input.#focus = null
      input.#lostFocus = false
    }
    contacts?.resetForSuspend()
    releaseCaptures(captures)
  }

  /** Invalidates a single local touch entry before releasing its browser capture. */
  dropLocalTouch(contact: LiveTouchContact): void {
    if (this.#touches.get(contact.pointerId) === contact) {
      this.#touches.delete(contact.pointerId)
    }
  }

  /** Forced loss for every live touch on this root, reconciled with the worker. */
  loseTouches(): void {
    this.#contacts.loseRoot(this)
  }

  /** Defer the leave until the next pointer event, even if this surface rejoins first. */
  detach(key: string): void {
    if (this.#focus?.key === key) this.#lostFocus = true
  }

  /** The window or popup closed. The page sends no event for an element that is taken away. */
  leave(): void {
    this.#setFocus(null)
    this.#releasePointer()
  }

  get held(): boolean {
    return this.#pressedPointer !== null || this.#touches.size > 0
  }

  retire(): void {
    this.leave()
    this.loseTouches()
    this.#lifetime.abort()
  }

  #on(
    type: SurfacePointerEvent,
    pointer: (event: PointerEvent) => void,
    touch: (event: PointerEvent) => void,
  ): void {
    this.#element.addEventListener(
      type,
      (event) => {
        if (!this.#surfaces.acceptsInput()) return
        if (event.pointerType === TOUCH_POINTER) return touch(event)
        if (type === PointerEventName.Down) this.#awaitsPress = false
        if (this.#awaitsPress && (isHeld(event) || type === PointerEventName.Up)) return
        pointer(event)
      },
      { signal: this.#lifetime.signal },
    )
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
    const held = isHeld(event)
    if (!held) this.#releasePointer()
    this.#track(event, held, {
      utimeUs: eventMicroseconds(event.timeStamp),
      dx: event.movementX,
      dy: event.movementY,
    })
  }

  readonly #pointerDown = (event: PointerEvent): void => {
    if (!this.#track(event, false)) return
    if (this.#remainingButtons) this.#forgetPress()
    this.#pressedPointer = event.pointerId
    this.#capture(event.pointerId)
    this.#button(event, WlPointerButtonState.Pressed)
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
    if (isHeld(event)) return this.#followRemainingButtons(event.pointerId)
    this.#releasePointer()
    this.#track(event, false)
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

  #matchesBinding(contact: LiveTouchContact): boolean {
    return (
      contact.connectionGen === this.#surfaces.connectionGen &&
      contact.rootIncarnation === this.#surfaces.rootIncarnation &&
      contact.document === this.#element.ownerDocument
    )
  }

  readonly #touchDown = (event: PointerEvent): void => {
    if (!this.#element.isConnected) return
    const existing = this.#touches.get(event.pointerId)
    if (existing) {
      if (this.#matchesBinding(existing)) return
      this.#contacts.loseContacts([existing])
    }
    const { connectionGen } = this.#surfaces
    if (this.#contacts.isBlocked(connectionGen)) return
    const { x, y } = this.#pointOf(event)
    const hit = this.#surfaces.hitTest(x, y)
    if (!hit) return
    const contact = this.#contacts.allocate(
      this,
      event.pointerId,
      hit,
      this.#surfaces,
      this.#element.ownerDocument,
    )
    if (!contact) return
    this.#capture(event.pointerId)
    this.#touches.set(event.pointerId, contact)
    this.#post({
      type: WorkerInType.TouchDown,
      ...this.#target(hit),
      timeMs: Math.round(event.timeStamp),
      touchId: contact.touchId,
      x: hit.x,
      y: hit.y,
    })
  }

  /** WebKit drops capture at the first pointerup even when another button is down. */
  #followRemainingButtons(pointerId: number): void {
    if (this.#remainingButtons || pointerId !== this.#pressedPointer) return
    this.#remainingButtons = new AbortController()
    const options = { capture: true, signal: this.#remainingButtons.signal }
    const follow = (event: PointerEvent) => {
      if (event.pointerId !== pointerId || event.composedPath().includes(this.#element)) return
      event.stopPropagation()
      if (event.type === PointerEventName.Move) this.#pointerMove(event)
    }
    const doc = this.#element.ownerDocument
    doc.addEventListener(PointerEventName.Over, follow, options)
    doc.addEventListener(PointerEventName.Move, follow, options)
  }

  #forgetPress(): void {
    this.#pressedPointer = null
    this.#remainingButtons?.abort()
    this.#remainingButtons = null
  }

  readonly #releasePointer = (): void => {
    const id = this.#pressedPointer
    if (id === null) return
    this.#forgetPress()
    releaseCaptures([[this.#element, id]])
  }

  /** Keep the drag on this root even outside it or when the original canvas goes away. */
  #capture(pointerId: number): void {
    try {
      this.#element.setPointerCapture(pointerId)
    } catch {
      // Synthetic pointers cannot be captured. Their events still bubble from the canvas.
    }
  }

  #resolveContact(pointerId: number): LiveTouchContact | null {
    const contact = this.#touches.get(pointerId)
    if (!contact) return null
    if (this.#matchesBinding(contact)) return contact
    this.#contacts.loseContacts([contact])
    return null
  }

  /** A touch belongs to the surface it began on until it ends, and moves only while that shows. */
  readonly #touchMove = (event: PointerEvent): void => {
    const contact = this.#resolveContact(event.pointerId)
    if (!contact) return
    const point = this.#pointOf(event)
    const pos = this.#surfaces.toSurface(contact.hit.key, point.x, point.y)
    if (!pos) return
    this.#post({
      type: WorkerInType.TouchMotion,
      ...this.#target(contact.hit),
      timeMs: Math.round(event.timeStamp),
      touchId: contact.touchId,
      x: pos.x,
      y: pos.y,
    })
  }

  readonly #touchUp = (event: PointerEvent): void => {
    const contact = this.#resolveContact(event.pointerId)
    if (!contact) return
    this.#touches.delete(event.pointerId)
    this.#contacts.endContact(contact)
    this.#post({
      type: WorkerInType.TouchUp,
      connectionGen: contact.connectionGen,
      timeMs: Math.round(event.timeStamp),
      touchId: contact.touchId,
    })
  }

  /** Reconcile cancellation with the worker so rejected downs cannot cancel admitted siblings. */
  readonly #touchCancel = (event: PointerEvent): void => {
    const contact = this.#touches.get(event.pointerId)
    if (!contact) return
    this.#contacts.loseContacts([contact])
  }

  readonly #wheel = (event: WheelEvent): void => {
    const held = isHeld(event)
    if (!held) this.#releasePointer()
    if (!this.#surfaces.acceptsInput() || (this.#awaitsPress && held)) return
    if (!this.#track(event, held)) return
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
