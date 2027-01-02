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
    // A fill can leave the surviving tiles in a different order. Keep every old foreground
    // neighbour in front of the departure, along with any new arrivals above those neighbours.
    const known = new Set(this.#frontToBack)
    const positions = new Map<Frame, number>()
    for (const [index, entry] of next.entries()) {
      if (known.has(entry)) positions.set(entry, index)
    }
    let slot = positions.values().next().value ?? next.length
    let inserted = 0
    for (const entry of this.#frontToBack) {
      const index = positions.get(entry)
      if (index !== undefined) slot = Math.max(slot, index + 1)
      if (this.#departing.has(entry.frame)) next.splice(slot + inserted++, 0, entry)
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
