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
  requestPointerLock(options?: { readonly unadjustedMovement?: boolean }): Promise<void> | void
}

/** `element` is the attempt's element, or `undefined` when the request named no element. */
export type PointerLockReport = (
  target: PointerLockTarget,
  outcome: PointerLockOutcomeValue,
  element: PointerLockElement | undefined,
) => void

interface LockAttempt {
  readonly target: PointerLockTarget
  readonly element: PointerLockElement
  /** Engines without the promise API report failure only through `pointerlockerror`. */
  legacy: boolean
}

/** Converts a DOM event timestamp (ms since the time origin) to whole microseconds. */
export function eventMicroseconds(timeStampMs: number): number {
  return Math.round(timeStampMs * MICROSECONDS_PER_MS)
}

function sameTarget(a: PointerLockTarget, connectionGen: number, token: number): boolean {
  return a.connectionGen === connectionGen && a.token === token
}

/**
 * Page half of `zwp_locked_pointer_v1`: turns worker lock requests into browser Pointer Lock
 * and reports `Locked`, `Failed` or `Released` (Escape, blur, element removal) back.
 * The browser owns the escape gesture; this controller never re-requests on its own.
 */
export class PointerLockController {
  readonly #doc: PointerLockDocument
  readonly #report: PointerLockReport
  #pending: LockAttempt | null = null
  #active: LockAttempt | null = null
  /** Cancelled or superseded attempts the browser may still grant; such a grant is exited. */
  readonly #abandoned = new Set<LockAttempt>()
  #disposed = false

  constructor(doc: PointerLockDocument, report: PointerLockReport, signal: AbortSignal) {
    this.#doc = doc
    this.#report = report
    doc.addEventListener(LockEvent.Change, () => this.#onChange(), { signal })
    doc.addEventListener(LockEvent.Error, () => this.#onError(), { signal })
  }

  get activeTarget(): PointerLockTarget | null {
    return this.#active?.target ?? null
  }

  isLockedTo(element: PointerLockElement): boolean {
    return this.#active?.element === element && this.#doc.pointerLockElement === element
  }

  /**
   * Whether a lock on `element` is being acquired or is held. Boundary events in that window
   * are unreliable: Chromium can report `pointerleave` while acquiring, after hit-testing a
   * stale position, so the host checks such a leave against the pointer's real position.
   */
  isLockPendingOrHeld(element: PointerLockElement): boolean {
    return this.#pending?.element === element || this.isLockedTo(element)
  }

  request(target: PointerLockTarget, element: PointerLockElement | undefined): void {
    if (this.#disposed) return
    if (!element) {
      this.#report(target, PointerLockOutcome.Failed, undefined)
      return
    }
    const superseded = this.#pending
    if (superseded) {
      this.#abandon(superseded)
      this.#report(superseded.target, PointerLockOutcome.Failed, superseded.element)
    }
    const attempt: LockAttempt = { target, element, legacy: false }
    this.#pending = attempt
    void this.#lock(attempt)
  }

  /**
   * Worker-side deactivation: drop the attempt or exit the lock without reporting back.
   * Returns the element the cancelled attempt or lock targeted, if one matched.
   */
  cancel(connectionGen: number, token: number): PointerLockElement | null {
    const pending = this.#pending
    if (pending && sameTarget(pending.target, connectionGen, token)) {
      this.#abandon(pending)
      return pending.element
    }
    const active = this.#active
    if (!active || !sameTarget(active.target, connectionGen, token)) return null
    this.#exitActive()
    return active.element
  }

  releaseConnection(connectionGen: number): void {
    if (this.#pending?.target.connectionGen === connectionGen) this.#abandon(this.#pending)
    if (this.#active?.target.connectionGen === connectionGen) this.#exitActive()
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    if (this.#pending) this.#abandon(this.#pending)
    if (this.#active) this.#exitActive()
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
    if (!attempt.legacy && this.#abandoned.delete(attempt)) {
      this.#exitStaleGrant(attempt.element)
      return
    }
    // Engines differ on whether the promise settles before or after `pointerlockchange`.
    this.#onChange()
  }

  /** Returns `false` when the attempt went stale before its fallback request was issued. */
  async #requestLock(attempt: LockAttempt): Promise<boolean> {
    try {
      // Raw deltas suit 3D viewports. Engines without OS support reject with NotSupportedError.
      const result = attempt.element.requestPointerLock({ unadjustedMovement: true })
      attempt.legacy = !(result instanceof Promise)
      await result
      return true
    } catch (error) {
      if (!(error instanceof DOMException) || error.name !== NOT_SUPPORTED_ERROR) throw error
    }
    if (this.#pending !== attempt) return false
    const fallback = attempt.element.requestPointerLock()
    attempt.legacy = !(fallback instanceof Promise)
    await fallback
    return true
  }

  #abandon(attempt: LockAttempt): void {
    if (this.#pending === attempt) this.#pending = null
    this.#abandoned.add(attempt)
  }

  #exitActive(): void {
    const active = this.#active
    this.#active = null
    if (active && this.#doc.pointerLockElement === active.element) this.#doc.exitPointerLock()
  }

  #onChange(): void {
    const element = this.#doc.pointerLockElement
    const active = this.#active
    if (active && element !== active.element) {
      this.#active = null
      this.#report(active.target, PointerLockOutcome.Released, active.element)
    }
    const pending = this.#pending
    if (pending && element === pending.element) {
      this.#promote(pending)
      return
    }
    this.#exitIfAbandoned(element)
  }

  #promote(attempt: LockAttempt): void {
    this.#pending = null
    // The element now belongs to this attempt, so older grants to it are no longer stale.
    // Clearing them any earlier would let a grant survive a replacement that then fails.
    for (const old of this.#abandoned) {
      if (old.element === attempt.element) this.#abandoned.delete(old)
    }
    const previous = this.#active
    this.#active = attempt
    if (previous) this.#report(previous.target, PointerLockOutcome.Released, previous.element)
    this.#report(attempt.target, PointerLockOutcome.Locked, attempt.element)
  }

  /** Exits a lock granted to an abandoned attempt unless a live attempt now owns it. */
  #exitStaleGrant(element: PointerLockElement): void {
    if (this.#doc.pointerLockElement !== element) return
    if (element === this.#active?.element || element === this.#pending?.element) return
    this.#doc.exitPointerLock()
  }

  /**
   * Legacy engines report grants only through `pointerlockchange`, so each change to an
   * element with abandoned legacy attempts exits once and retires one of them. Promise-based
   * attempts are retired by their own promise in `#lock`.
   */
  #exitIfAbandoned(element: Element | null): void {
    if (element === null || element === this.#active?.element) return
    for (const attempt of this.#abandoned) {
      if (!attempt.legacy || attempt.element !== element) continue
      this.#abandoned.delete(attempt)
      this.#doc.exitPointerLock()
      return
    }
  }

  // Promise engines also fire `pointerlockerror` for the rejected unadjusted request, even
  // while the plain fallback is still pending, so only legacy engines settle from the event.
  #onError(): void {
    if (this.#pending?.legacy) this.#fail(this.#pending)
  }

  #fail(attempt: LockAttempt): void {
    this.#abandoned.delete(attempt)
    if (this.#pending !== attempt) return
    this.#pending = null
    this.#report(attempt.target, PointerLockOutcome.Failed, attempt.element)
  }
}
