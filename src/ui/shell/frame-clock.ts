import type { FrameClock } from '../../wm'

interface Pending {
  readonly run: () => void
  handle: number
}

const VISIBILITY_CHANGE = 'visibilitychange'

/** Keep the WM's cancellation handles stable when a hidden page stops receiving frames. */
export class DesktopClock implements FrameClock {
  readonly #others = new Set<Document>()
  readonly #pending = new Map<number, Pending>()
  #next = 1
  #active: Document

  constructor(private readonly main: Document) {
    this.#active = main
  }

  watch(doc: Document, signal: AbortSignal): void {
    signal.throwIfAborted()
    if (!this.#others.size) this.main.addEventListener(VISIBILITY_CHANGE, this.#select)
    this.#others.add(doc)
    doc.addEventListener(VISIBILITY_CHANGE, this.#select, { signal })
    signal.addEventListener(
      'abort',
      () => {
        this.#others.delete(doc)
        if (!this.#others.size) this.main.removeEventListener(VISIBILITY_CHANGE, this.#select)
        this.#select()
      },
      { once: true },
    )
    this.#select()
  }

  requestFrame(run: () => void): number {
    const id = this.#next++
    const pending = { run, handle: 0 }
    this.#pending.set(id, pending)
    this.#schedule(id, pending)
    return id
  }

  cancelFrame(id: number): void {
    const pending = this.#pending.get(id)
    if (!pending) return
    this.#pending.delete(id)
    cancel(this.#active, pending.handle)
  }

  #schedule(id: number, pending: Pending): void {
    const doc = this.#active
    const deliver = () => {
      if (this.#active !== doc || pending.handle !== handle || !this.#pending.delete(id)) return
      pending.run()
    }
    let handle: number
    try {
      handle = doc.defaultView!.requestAnimationFrame(deliver)
    } catch (error) {
      if (doc === this.main) {
        this.#pending.delete(id)
        throw error
      }
      // Navigation can revoke a proxy before pagehide reaches the opener.
      this.#others.delete(doc)
      this.#select()
      return
    }
    pending.handle = handle
  }

  #select = () => {
    if (this.main.hidden) {
      for (const doc of this.#others) {
        if (!doc.hidden && doc.defaultView) return this.#switch(doc)
      }
    }
    this.#switch(this.main)
  }

  #switch(doc: Document): void {
    if (this.#active === doc) return
    const previous = this.#active
    this.#active = doc
    for (const [id, pending] of this.#pending) {
      cancel(previous, pending.handle)
      this.#schedule(id, pending)
      if (this.#active !== doc) break
    }
  }
}

function cancel(doc: Document, handle: number): void {
  try {
    doc.defaultView?.cancelAnimationFrame(handle)
  } catch {
    // The callback guard also retires work from an inaccessible window.
  }
}
