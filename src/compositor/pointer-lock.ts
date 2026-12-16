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

export type PointerLockReport = (
  target: PointerLockTarget,
  outcome: PointerLockOutcomeValue,
) => void

interface LockAttempt {
  readonly target: PointerLockTarget
  readonly element: PointerLockElement
  cancelled: boolean
  /** Engines without the promise API report failure only through `pointerlockerror`. */
  legacy: boolean
}

/** Converts a DOM event timestamp (ms since the time origin) to whole microseconds. */
export function eventMicroseconds(timeStampMs: number): number {
  return Math.round(timeStampMs * MICROSECONDS_PER_MS)
}

async function requestLock(attempt: LockAttempt): Promise<void> {
  try {
    // Raw deltas suit 3D viewports. Engines without OS support reject with NotSupportedError.
    const result = attempt.element.requestPointerLock({ unadjustedMovement: true })
    attempt.legacy = !(result instanceof Promise)
    await result
    return
  } catch (error) {
    if (!(error instanceof DOMException) || error.name !== NOT_SUPPORTED_ERROR) throw error
  }
  await attempt.element.requestPointerLock()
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

  request(target: PointerLockTarget, element: PointerLockElement | undefined): void {
    if (this.#disposed) return
    if (!element) {
      this.#report(target, PointerLockOutcome.Failed)
      return
    }
    const superseded = this.#pending
    const attempt: LockAttempt = { target, element, cancelled: false, legacy: false }
    this.#pending = attempt
    if (superseded && !superseded.cancelled)
      this.#report(superseded.target, PointerLockOutcome.Failed)
    void this.#lock(attempt)
  }

  /** Worker-side deactivation: drop the attempt or exit the lock without reporting back. */
  cancel(connectionGen: number, token: number): void {
    if (this.#pending && sameTarget(this.#pending.target, connectionGen, token)) {
      this.#pending.cancelled = true
    }
    if (this.#active && sameTarget(this.#active.target, connectionGen, token)) {
      this.#exitActive()
    }
  }

  releaseConnection(connectionGen: number): void {
    if (this.#pending?.target.connectionGen === connectionGen) this.#pending.cancelled = true
    if (this.#active?.target.connectionGen === connectionGen) this.#exitActive()
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    if (this.#pending) this.#pending.cancelled = true
    if (this.#active) this.#exitActive()
  }

  async #lock(attempt: LockAttempt): Promise<void> {
    try {
      await requestLock(attempt)
    } catch {
      this.#fail(attempt)
      return
    }
    // Engines differ on whether the promise settles before or after `pointerlockchange`.
    this.#onChange()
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
      this.#report(active.target, PointerLockOutcome.Released)
    }
    const pending = this.#pending
    if (!pending || element !== pending.element) return
    this.#pending = null
    if (pending.cancelled || this.#disposed) {
      this.#doc.exitPointerLock()
      return
    }
    this.#active = pending
    this.#report(pending.target, PointerLockOutcome.Locked)
  }

  // Promise engines also fire `pointerlockerror` for the rejected unadjusted request, even
  // while the plain fallback is still pending, so only legacy engines settle from the event.
  #onError(): void {
    if (this.#pending?.legacy) this.#fail(this.#pending)
  }

  #fail(attempt: LockAttempt): void {
    if (this.#pending !== attempt) return
    this.#pending = null
    if (!attempt.cancelled && !this.#disposed) {
      this.#report(attempt.target, PointerLockOutcome.Failed)
    }
  }
}
