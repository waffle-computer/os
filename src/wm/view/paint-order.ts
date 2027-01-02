import type { Frame } from './coverage'

const PAINT_LEVEL = '--wos-paint-level'

/** Keep departing pixels between their neighbours as the engine compacts the live ranks. */
export class PaintOrder {
  #frontToBack: Frame[] = []
  readonly #departing = new Set<HTMLElement>()

  hold(frame: HTMLElement): () => void {
    this.#departing.add(frame)
    return () => {
      this.#departing.delete(frame)
      this.#frontToBack = this.#frontToBack.filter((entry) => entry.frame !== frame)
      frame.style.setProperty(PAINT_LEVEL, '')
      if (this.#departing.size) return
      for (const entry of this.#frontToBack) entry.frame.style.setProperty(PAINT_LEVEL, '')
    }
  }

  /** Reuse the coverage sort. Only overlapping lifetimes need temporary levels. */
  update(stack: Frame[]): number {
    if (!this.#departing.size) {
      this.#frontToBack = stack
      return 0
    }
    const next = stack.filter(({ view }) => view?.visible)
    const live = new Set(next)
    // Count surviving slots from the back. New arrivals and newly raised windows go in front.
    let below = 0
    for (let i = this.#frontToBack.length - 1; i >= 0; i--) {
      const entry = this.#frontToBack[i]!
      if (this.#departing.has(entry.frame)) next.splice(next.length - below, 0, entry)
      else if (!live.has(entry)) continue
      below++
    }
    for (const [index, { frame }] of next.entries()) {
      const level = String(next.length - index)
      if (frame.style.getPropertyValue(PAINT_LEVEL) !== level)
        frame.style.setProperty(PAINT_LEVEL, level)
    }
    this.#frontToBack = next
    return next.length
  }
}
