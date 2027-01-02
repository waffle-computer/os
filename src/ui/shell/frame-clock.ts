import type { FrameClock } from '../../wm'

interface Pending {
  readonly run: () => void
  handle: number
  token: number
}

const VISIBILITY_CHANGE = 'visibilitychange'
const HIDDEN_VISIBILITY: DocumentVisibilityState = 'hidden'
const NO_HANDLE = 0
const NO_TOKEN = 0

const SecondaryState = {
  Visible: 'visible',
  Hidden: 'hidden',
  Revoked: 'revoked',
} as const

type SecondaryStateValue = (typeof SecondaryState)[keyof typeof SecondaryState]

function isDocumentHidden(doc: Document): boolean {
  return doc.hidden || doc.visibilityState === HIDDEN_VISIBILITY
}

function probeSecondary(doc: Document): SecondaryStateValue {
  try {
    const view = doc.defaultView
    if (!view || view.closed) return SecondaryState.Revoked
    return isDocumentHidden(doc) ? SecondaryState.Hidden : SecondaryState.Visible
  } catch {
    return SecondaryState.Revoked
  }
}

/** Keep cancellation handles stable and track visibility across attached desktop documents. */
export class DesktopClock implements FrameClock {
  readonly #others = new Set<Document>()
  readonly #pending = new Map<number, Pending>()
  readonly #visibilityListeners = new Set<(isHidden: boolean) => void>()
  #next = 1
  #nextToken = 1
  #lastNow = 0
  #active: Document
  #observingMain = false
  #isHidden: boolean

  constructor(private readonly main: Document) {
    this.#active = main
    this.#isHidden = isDocumentHidden(main)
  }

  /** Hidden only when no attached desktop document is visible. */
  get isHidden(): boolean {
    return this.#computeHidden()
  }

  /** Monotonic opener timebase in milliseconds, regardless of which document supplies frames. */
  now(): number {
    const raw = this.main.defaultView?.performance?.now() ?? performance.now()
    if (raw > this.#lastNow) this.#lastNow = raw
    return this.#lastNow
  }

  subscribeVisibility(listener: (isHidden: boolean) => void, signal: AbortSignal): void {
    signal.throwIfAborted()
    if (this.#visibilityListeners.size > 0) this.#notifyVisibility()
    else this.#isHidden = this.#computeHidden()
    signal.throwIfAborted()
    const notify = (hidden: boolean) => {
      if (!signal.aborted) listener(hidden)
    }
    this.#visibilityListeners.add(notify)
    this.#syncMainObserver()
    signal.addEventListener(
      'abort',
      () => {
        this.#visibilityListeners.delete(notify)
        this.#syncMainObserver()
      },
      { once: true },
    )
  }

  watch(doc: Document, signal: AbortSignal): void {
    signal.throwIfAborted()
    this.#others.add(doc)
    this.#syncMainObserver()
    doc.addEventListener(VISIBILITY_CHANGE, this.#select, { signal })
    signal.addEventListener(
      'abort',
      () => {
        this.#others.delete(doc)
        this.#syncMainObserver()
        this.#select()
      },
      { once: true },
    )
    this.#select()
  }

  requestFrame(run: () => void): number {
    const id = this.#next++
    const pending: Pending = { run, handle: NO_HANDLE, token: NO_TOKEN }
    this.#pending.set(id, pending)
    this.#schedule(id, pending)
    return id
  }

  cancelFrame(id: number): void {
    const pending = this.#pending.get(id)
    if (!pending) return
    this.#pending.delete(id)
    const handle = pending.handle
    pending.token = NO_TOKEN
    pending.handle = NO_HANDLE
    cancel(this.#active, handle)
  }

  #syncMainObserver(): void {
    const needed = this.#others.size > 0 || this.#visibilityListeners.size > 0
    if (needed === this.#observingMain) return
    this.#observingMain = needed
    if (needed) {
      this.main.addEventListener(VISIBILITY_CHANGE, this.#select)
      return
    }
    this.main.removeEventListener(VISIBILITY_CHANGE, this.#select)
  }

  #firstVisibleOther(): Document | null {
    let found: Document | null = null
    let evicted = false
    for (const doc of Array.from(this.#others)) {
      const state = probeSecondary(doc)
      if (state === SecondaryState.Visible) {
        found = doc
        break
      }
      if (state === SecondaryState.Revoked) {
        this.#others.delete(doc)
        evicted = true
      }
    }
    if (evicted) this.#syncMainObserver()
    return found
  }

  #isActiveRevoked(): boolean {
    if (this.#active === this.main) return false
    return (
      !this.#others.has(this.#active) || probeSecondary(this.#active) === SecondaryState.Revoked
    )
  }

  #evict(doc: Document): void {
    this.#others.delete(doc)
    this.#syncMainObserver()
    this.#select()
  }

  #computeHidden(): boolean {
    if (!isDocumentHidden(this.main)) {
      if (this.#active !== this.main) this.#switch(this.main)
      return false
    }
    const visible = this.#firstVisibleOther()
    if (!this.#isActiveRevoked()) return visible === null
    this.#others.delete(this.#active)
    this.#syncMainObserver()
    this.#switch(visible ?? this.main)
    if (visible && this.#others.has(visible)) return false
    return this.#firstVisibleOther() === null
  }

  #pickActive(): Document {
    if (!isDocumentHidden(this.main)) return this.main
    return this.#firstVisibleOther() ?? this.main
  }

  #schedule(id: number, pending: Pending): void {
    const doc = this.#active
    if (doc !== this.main && probeSecondary(doc) === SecondaryState.Revoked) {
      this.#evict(doc)
      return
    }
    const token = this.#nextToken++
    pending.token = token
    pending.handle = NO_HANDLE
    const deliver = () => {
      if (pending.token !== token || !this.#pending.delete(id)) return
      pending.token = NO_TOKEN
      pending.handle = NO_HANDLE
      pending.run()
    }
    try {
      const handle = doc.defaultView!.requestAnimationFrame(deliver)
      if (pending.token === token) pending.handle = handle
    } catch (error) {
      pending.token = NO_TOKEN
      pending.handle = NO_HANDLE
      if (doc === this.main) {
        this.#pending.delete(id)
        throw error
      }
      // Navigation can revoke a proxy before pagehide reaches the opener.
      this.#evict(doc)
    }
  }

  #select = () => {
    this.#switch(this.#pickActive())
    this.#notifyVisibility()
  }

  #switch(doc: Document): void {
    if (this.#active === doc) return
    const previous = this.#active
    const entries = Array.from(this.#pending)
    for (const [, pending] of entries) {
      const handle = pending.handle
      pending.token = NO_TOKEN
      pending.handle = NO_HANDLE
      cancel(previous, handle)
    }
    this.#active = doc
    for (const [id, pending] of entries) {
      if (this.#pending.get(id) !== pending) continue
      this.#schedule(id, pending)
      if (this.#active !== doc) break
    }
  }

  #notifyVisibility(): void {
    const hidden = this.#computeHidden()
    if (hidden === this.#isHidden) return
    this.#isHidden = hidden
    for (const listener of Array.from(this.#visibilityListeners)) listener(hidden)
  }
}

function cancel(doc: Document, handle: number): void {
  if (handle === NO_HANDLE) return
  try {
    doc.defaultView?.cancelAnimationFrame(handle)
  } catch {
    // The callback guard also retires work from an inaccessible window.
  }
}
