const RESET_DELAY_MS = 0

/** Frame clock subset needed by `FrameTicker` to pace ticks across attached desktop documents. */
export interface FrameTickerClock {
  requestFrame(callback: () => void): number
  cancelFrame(handle: number): void
  now(): number
}

function currentTimelineMs(doc?: Document): number | null {
  const target = doc ?? (typeof document !== 'undefined' ? document : undefined)
  const current = target?.timeline?.currentTime
  return typeof current === 'number' && Number.isFinite(current) ? current : null
}

function currentFrameMs(clock: FrameTickerClock | null, doc?: Document): number {
  if (clock) return clock.now()
  return currentTimelineMs(doc) ?? performance.now()
}

/**
 * Single owner of page-to-worker `FrameTick` pacing. Steady-state updates wait for the next
 * animation frame (driven by the active desktop clock when provided); rAF-bound cold installs
 * flush once in the current frame via a coalesced microtask so callbacks do not slip by an extra
 * vsync.
 */
export class FrameTicker {
  readonly #emit: (timestampMs: number) => void
  readonly #clock: FrameTickerClock | null
  readonly #doc?: Document
  #frameNeeded = false
  #pendingFlush = false
  #emittedInFrame = false
  #emittedTimelineMs: number | null = null
  #resetTimer: ReturnType<typeof setTimeout> | null = null
  #rafId: number | null = null
  #lastTimestampMs = 0
  #disposed = false

  constructor(
    emit: (timestampMs: number) => void,
    clock: FrameTickerClock | null = null,
    doc?: Document,
  ) {
    this.#emit = emit
    this.#clock = clock
    this.#doc = doc
  }

  schedule(): void {
    if (this.#disposed || this.#pendingFlush) return
    this.#frameNeeded = true
    if (this.#rafId !== null) return
    const clock = this.#clock
    const deliver = (timestamp?: number) => {
      this.#rafId = null
      if (this.#disposed || !this.#frameNeeded) return
      this.#frameNeeded = false
      this.#markEmittedInFrame()
      const raw = clock ? clock.now() : (timestamp ?? performance.now())
      this.#emitMonotonic(raw)
    }
    this.#rafId = clock ? clock.requestFrame(() => deliver()) : requestAnimationFrame(deliver)
  }

  flushNow(): void {
    if (this.#disposed || this.#alreadyEmittedInFrame()) return
    this.#markEmittedInFrame()
    this.#cancelPendingFrame()
    this.#frameNeeded = false
    this.#pendingFlush = true
    queueMicrotask(() => {
      this.#pendingFlush = false
      if (this.#disposed) return
      this.#emitMonotonic(currentFrameMs(this.#clock, this.#doc))
    })
  }

  dispose(): void {
    this.#disposed = true
    this.#cancelPendingFrame()
    if (this.#resetTimer !== null) {
      clearTimeout(this.#resetTimer)
      this.#resetTimer = null
    }
    this.#frameNeeded = false
    this.#pendingFlush = false
    this.#emittedInFrame = false
    this.#emittedTimelineMs = null
  }

  #cancelPendingFrame(): void {
    if (this.#rafId === null) return
    const handle = this.#rafId
    this.#rafId = null
    if (this.#clock) this.#clock.cancelFrame(handle)
    else cancelAnimationFrame(handle)
  }

  #alreadyEmittedInFrame(): boolean {
    if (!this.#emittedInFrame) return false
    const nowTimeline = currentTimelineMs(this.#doc)
    if (
      nowTimeline !== null &&
      this.#emittedTimelineMs !== null &&
      nowTimeline !== this.#emittedTimelineMs
    ) {
      this.#emittedInFrame = false
      this.#emittedTimelineMs = null
      return false
    }
    return true
  }

  #markEmittedInFrame(): void {
    this.#emittedInFrame = true
    this.#emittedTimelineMs = currentTimelineMs(this.#doc)
    if (this.#resetTimer !== null) clearTimeout(this.#resetTimer)
    this.#resetTimer = setTimeout(() => {
      this.#resetTimer = null
      this.#emittedInFrame = false
      this.#emittedTimelineMs = null
    }, RESET_DELAY_MS)
  }

  #emitMonotonic(rawMs: number): void {
    const next = Math.max(this.#lastTimestampMs, Math.round(rawMs))
    this.#lastTimestampMs = next
    this.#emit(next)
  }
}
