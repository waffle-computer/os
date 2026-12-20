/** The one source of animation frames; the opener's `requestAnimationFrame` in the browser. */
export interface FrameClock {
  requestFrame(callback: () => void): number
  cancelFrame(handle: number): void
}

/** The read-only boundary between the engine and its views. */
export interface OutputStore<T> {
  get(): T
  subscribe(listener: (value: T) => void, signal: AbortSignal): void
  /** Delivers now if a newer value is pending, so a caller can write the DOM in the same tick. */
  flush(): void
}

/** Coalesces writes until the next frame unless a caller explicitly flushes them. */
export class BatchedOutput<T> implements OutputStore<T> {
  readonly #clock: FrameClock
  readonly #listeners = new Set<(value: T) => void>()
  #value: T
  #delivered: T
  #handle: number | null = null

  constructor(initial: T, clock: FrameClock) {
    this.#value = initial
    this.#delivered = initial
    this.#clock = clock
  }

  get(): T {
    return this.#value
  }

  get pending(): boolean {
    return this.#value !== this.#delivered
  }

  set(value: T): void {
    this.#value = value
    if (value === this.#delivered || this.#handle !== null) return
    this.#handle = this.#clock.requestFrame(() => {
      this.#handle = null
      this.#deliver()
    })
  }

  subscribe(listener: (value: T) => void, signal: AbortSignal): void {
    if (signal.aborted) return
    const notify = (value: T) => {
      if (!signal.aborted) listener(value)
    }
    this.#listeners.add(notify)
    signal.addEventListener('abort', () => this.#listeners.delete(notify), { once: true })
  }

  flush(): void {
    if (this.#handle !== null) {
      this.#clock.cancelFrame(this.#handle)
      this.#handle = null
    }
    this.#deliver()
  }

  #deliver(): void {
    const value = this.#value
    if (value === this.#delivered) return
    this.#delivered = value
    for (const listener of Array.from(this.#listeners)) {
      // A listener may have flushed a newer frame synchronously.
      if (this.#delivered !== value) return
      listener(value)
    }
  }
}
