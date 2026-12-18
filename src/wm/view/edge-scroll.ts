import { SwipeConst } from '../sensors/swipe'

/** How the strip scrolls for a finger that holds a card near a side edge of the screen. */
export const EdgeScrollConst = {
  /** An edge reaches this share of the width into the screen. */
  Zone: 0.18,
  /** The finger rests near the edge this long before the strip scrolls. */
  DelayMs: 100,
  /** The speed with the finger right on the edge, in cards per second. */
  CardsPerSecond: 4,
} as const

const MS_PER_SECOND = 1000

/**
 * Edge scrolling while a card is held. Speed grows with the square of how deep in the zone the
 * finger is (hello-pangea/dnd), it starts after a short delay (niri), and an edge the finger never
 * moved toward stays still (dnd-kit), so a card picked up beside one does not run away.
 */
export class EdgeScroll {
  readonly #half: number
  readonly #zone: number
  /** Where the finger is, from the middle of the screen, and how far it has been each way (px). */
  #x: number
  #left: number
  #right: number
  #waitedMs = 0

  constructor(width: number, x: number) {
    this.#half = width / 2
    this.#zone = width * EdgeScrollConst.Zone
    this.#x = x
    this.#left = x
    this.#right = x
  }

  move(x: number): void {
    this.#x = x
    this.#left = Math.min(this.#left, x)
    this.#right = Math.max(this.#right, x)
  }

  /** The way the finger asks the strip to scroll: 1 for the cards on the right, -1 for the left. */
  get side(): number {
    const side = Math.sign(this.#x)
    const toward = side > 0 ? this.#x - this.#left : this.#right - this.#x
    return this.#depth > 0 && toward >= SwipeConst.AxisIntentPx ? side : 0
  }

  /** How many cards go by in the next `dtMs`, however it is cut into frames. */
  step(dtMs: number): number {
    if (this.side === 0) {
      this.#waitedMs = 0
      return 0
    }
    const waited = this.#waitedMs + dtMs
    const scrolling = Math.min(dtMs, Math.max(0, waited - EdgeScrollConst.DelayMs))
    this.#waitedMs = waited
    const speed = EdgeScrollConst.CardsPerSecond * this.#depth ** 2
    return (speed * scrolling) / MS_PER_SECOND
  }

  /** From 0, where the zone starts, to 1 at the edge. */
  get #depth(): number {
    const depth = (Math.abs(this.#x) - this.#half + this.#zone) / this.#zone
    return Math.min(1, Math.max(0, depth))
  }
}
