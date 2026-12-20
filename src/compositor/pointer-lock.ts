import { PointerLockOutcome, type PointerLockOutcomeValue, type PointerLockTarget } from './ports'

const NOT_SUPPORTED_ERROR = 'NotSupportedError'
const MICROSECONDS_PER_MS = 1000

const LockEvent = {
  Change: 'pointerlockchange',
  Error: 'pointerlockerror',
} as const

/** The slice of `Document` the controller needs, so tests can drive it without a browser. */
export interface PointerLockDocument {
  readonly pointerLockElement: Element | null
  exitPointerLock(): void
  addEventListener(
    type: (typeof LockEvent)[keyof typeof LockEvent],
    listener: () => void,
    options: AddEventListenerOptions,
  ): void
}

export interface PointerLockElement {
  readonly ownerDocument?: PointerLockDocument | null
  requestPointerLock(options?: { readonly unadjustedMovement?: boolean }): Promise<void> | void
}

export type PointerLockReport = (
  target: PointerLockTarget,
  outcome: PointerLockOutcomeValue,
) => void

interface LockAttempt {
  readonly target: PointerLockTarget
  readonly element: PointerLockElement
  readonly doc: PointerLockDocument
  /** Engines without the promise API report failure only through `pointerlockerror`. */
  legacy: boolean
  /** Set once cancelled, superseded, released, or retired so late promise grants exit once. */
  cancelled: boolean
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    'then' in value &&
    typeof value.then === 'function'
  )
}

function isNotSupportedError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    error.name === NOT_SUPPORTED_ERROR
  )
}

/** Converts a DOM event timestamp (ms since the time origin) to whole microseconds. */
export function eventMicroseconds(timeStampMs: number): number {
  return Math.round(timeStampMs * MICROSECONDS_PER_MS)
}

function sameTarget(a: PointerLockTarget, connectionGen: number, token: number): boolean {
  return a.connectionGen === connectionGen && a.token === token
}

function exitLockSafe(doc: PointerLockDocument): void {
  if (typeof doc.exitPointerLock !== 'function') return
  try {
    doc.exitPointerLock()
  } catch {
    // Closing or detached documents may reject exitPointerLock; state is already cleared.
  }
}

/**
 * Page half of `zwp_locked_pointer_v1`: turns worker lock requests into browser Pointer Lock
 * and reports `Locked`, `Failed` or `Released` (Escape, blur, element removal) back.
 * The browser owns the escape gesture; this controller never re-requests on its own.
 */
export class PointerLockController {
  readonly #defaultDoc: PointerLockDocument
  readonly #report: PointerLockReport
  readonly #signal: AbortSignal
  readonly #docs = new Map<PointerLockDocument, AbortController>()
  #pending: LockAttempt | null = null
  #active: LockAttempt | null = null
  /** Cancelled or superseded attempts the browser may still grant; such a grant is exited. */
  readonly #abandoned = new Set<LockAttempt>()
  #disposed = false

  constructor(doc: PointerLockDocument, report: PointerLockReport, signal: AbortSignal) {
    this.#defaultDoc = doc
    this.#report = report
    this.#signal = signal
    this.observeDocument(doc)
    signal.addEventListener('abort', () => this.#stopAllDocs(), { once: true })
  }

  get busy(): boolean {
    return Boolean(this.#active ?? this.#pending ?? this.#abandoned.size)
  }

  get activeTarget(): PointerLockTarget | null {
    return this.#active?.target ?? null
  }

  observeDocument(doc: PointerLockDocument): void {
    if (this.#disposed || this.#signal.aborted || this.#docs.has(doc)) return
    const abort = new AbortController()
    this.#docs.set(doc, abort)
    const signal = AbortSignal.any([this.#signal, abort.signal])
    doc.addEventListener(LockEvent.Change, () => this.#onChange(doc), { signal })
    doc.addEventListener(LockEvent.Error, () => this.#onError(doc), { signal })
  }

  /** Stops observing a retiring document and releases any pending or active lock held there. */
  retireDocument(doc: PointerLockDocument): void {
    const abort = this.#docs.get(doc)
    if (abort) {
      this.#docs.delete(doc)
      abort.abort()
    }
    if (this.#pending?.doc === doc) {
      const pending = this.#pending
      pending.cancelled = true
      this.#pending = null
      this.#exitStaleGrant(pending)
      this.#report(pending.target, PointerLockOutcome.Failed)
    }
    if (this.#active?.doc === doc) {
      const active = this.#active
      active.cancelled = true
      this.#active = null
      if (doc.pointerLockElement === active.element) exitLockSafe(doc)
      this.#report(active.target, PointerLockOutcome.Released)
    }
    for (const attempt of Array.from(this.#abandoned)) {
      if (attempt.doc !== doc) continue
      attempt.cancelled = true
      this.#abandoned.delete(attempt)
      this.#exitStaleGrant(attempt)
    }
  }

  /** Releases any pending or active lock bound to an element being detached or replaced. */
  releaseElement(element: PointerLockElement): void {
    if (this.#pending?.element === element) {
      const pending = this.#pending
      this.#abandon(pending)
      this.#exitStaleGrant(pending)
      this.#report(pending.target, PointerLockOutcome.Failed)
    }
    if (this.#active?.element === element) {
      const active = this.#active
      active.cancelled = true
      this.#active = null
      if (active.doc.pointerLockElement === active.element) exitLockSafe(active.doc)
      this.#report(active.target, PointerLockOutcome.Released)
    }
  }

  isLockedTo(element: PointerLockElement): boolean {
    const active = this.#active
    return active?.element === element && active.doc.pointerLockElement === element
  }

  /**
   * Reports a lock that the browser has ended, if it has. Firefox sends the first input of the freed
   * pointer before `pointerlockchange`, and the worker has to hear of the end first: it asks for the
   * lock again when a pointer that merely left comes back.
   */
  reportEnded(): void {
    const active = this.#active
    if (!active || active.doc.pointerLockElement === active.element) return
    this.#active = null
    this.#report(active.target, PointerLockOutcome.Released)
  }

  request(target: PointerLockTarget, element: PointerLockElement | undefined): void {
    if (this.#disposed) return
    if (!element) {
      this.#report(target, PointerLockOutcome.Failed)
      return
    }
    const doc = element.ownerDocument ?? this.#defaultDoc
    this.observeDocument(doc)
    const superseded = this.#pending
    if (superseded) {
      this.#abandon(superseded)
      this.#report(superseded.target, PointerLockOutcome.Failed)
    }
    const attempt: LockAttempt = { target, element, doc, legacy: false, cancelled: false }
    this.#pending = attempt
    void this.#lock(attempt)
  }

  /** Worker-side deactivation: drop the attempt or exit the lock without reporting back. */
  cancel(connectionGen: number, token: number): void {
    if (this.#pending && sameTarget(this.#pending.target, connectionGen, token)) {
      this.#abandon(this.#pending)
    }
    if (this.#active && sameTarget(this.#active.target, connectionGen, token)) {
      this.#exitActive()
    }
  }

  releaseConnection(connectionGen: number): void {
    if (this.#pending?.target.connectionGen === connectionGen) this.#abandon(this.#pending)
    if (this.#active?.target.connectionGen === connectionGen) this.#exitActive()
  }

  releaseAll(): void {
    const pending = this.#pending
    if (pending) this.#abandon(pending)
    if (this.#active) this.#exitActive()
    // The browser can have set pointerLockElement before either the event or the promise.
    if (pending) this.#exitStaleGrant(pending)
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.releaseAll()
    this.#stopAllDocs()
  }

  async #lock(attempt: LockAttempt): Promise<void> {
    let issued: boolean
    try {
      issued = await this.#requestLock(attempt)
    } catch {
      this.#fail(attempt)
      return
    }
    if (!issued) {
      this.#abandoned.delete(attempt)
      return
    }
    // A settled promise names the attempt it granted, so each stale grant is exited once.
    if (!attempt.legacy && (this.#abandoned.delete(attempt) || attempt.cancelled)) {
      this.#exitStaleGrant(attempt)
      return
    }
    // Engines differ on whether the promise settles before or after `pointerlockchange`.
    this.#onChange(attempt.doc, attempt)
  }

  /** Returns `false` when the attempt went stale before its fallback request was issued. */
  async #requestLock(attempt: LockAttempt): Promise<boolean> {
    try {
      // Raw deltas suit 3D viewports. Engines without OS support reject with NotSupportedError.
      const result = attempt.element.requestPointerLock({ unadjustedMovement: true })
      attempt.legacy = !isPromiseLike(result)
      await result
      return true
    } catch (error) {
      if (!isNotSupportedError(error)) throw error
    }
    if (this.#pending !== attempt) return false
    const fallback = attempt.element.requestPointerLock()
    attempt.legacy = !isPromiseLike(fallback)
    await fallback
    return true
  }

  #abandon(attempt: LockAttempt): void {
    attempt.cancelled = true
    if (this.#pending === attempt) this.#pending = null
    this.#abandoned.add(attempt)
  }

  #exitActive(): void {
    const active = this.#active
    this.#active = null
    if (!active) return
    active.cancelled = true
    if (active.doc.pointerLockElement === active.element) exitLockSafe(active.doc)
  }

  #onChange(doc: PointerLockDocument, granted?: LockAttempt): void {
    this.reportEnded()
    const element = doc.pointerLockElement
    if (!element) return
    const pending = this.#pending
    // A change names a canvas, not the request. When two views used that same canvas,
    // wait for the granting promise. Legacy engines deliver the changes in request order.
    for (const attempt of this.#abandoned) {
      if (attempt.doc !== doc || attempt.element !== element) continue
      if (!attempt.legacy && pending === granted) continue
      if (attempt.legacy) {
        this.#abandoned.delete(attempt)
        this.#exitStaleGrant(attempt)
      }
      return
    }
    if (pending && pending.doc === doc && element === pending.element) this.#promote(pending)
  }

  #promote(attempt: LockAttempt): void {
    this.#pending = null
    const previous = this.#active
    this.#active = attempt
    if (previous) this.#report(previous.target, PointerLockOutcome.Released)
    this.#report(attempt.target, PointerLockOutcome.Locked)
  }

  /** Exits a lock granted to an abandoned attempt unless a live attempt now owns it. */
  #exitStaleGrant(attempt: Pick<LockAttempt, 'doc' | 'element'>): void {
    if (attempt.doc.pointerLockElement !== attempt.element) return
    if (attempt.element === this.#active?.element) return
    exitLockSafe(attempt.doc)
  }

  // Promise engines also fire `pointerlockerror` for the rejected unadjusted request, even
  // while the plain fallback is still pending, so only legacy engines settle from the event.
  #onError(doc: PointerLockDocument): void {
    for (const abandoned of this.#abandoned) {
      if (!abandoned.legacy || abandoned.doc !== doc) continue
      this.#abandoned.delete(abandoned)
      return
    }
    if (this.#pending?.legacy && this.#pending.doc === doc) this.#fail(this.#pending)
  }

  #fail(attempt: LockAttempt): void {
    this.#abandoned.delete(attempt)
    if (this.#pending !== attempt) return
    this.#pending = null
    this.#report(attempt.target, PointerLockOutcome.Failed)
  }

  #stopAllDocs(): void {
    for (const abort of this.#docs.values()) abort.abort()
    this.#docs.clear()
  }
}
