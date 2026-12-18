import { SwipeConst } from '../sensors/swipe'

/** How the strip scrolls for a finger that holds a card near a side edge of the screen. */
export const EdgeScrollConst = {
  /** The finger rests near the edge this long before the strip scrolls. */
  DelayMs: 100,
  /** The speed with the finger right on the edge, in cards per second. */
  CardsPerSecond: 4,
} as const

const MS_PER_SECOND = 1000

/**
 * Edge scrolling while a card is held. Speed grows with the square of how deep in an edge's zone
 * the finger is (hello-pangea/dnd), it starts after a short delay (niri), and an edge the finger
 * never moved toward stays still (dnd-kit), so a card picked up beside one does not run away. A
 * zone starts past the finger's place with the card one slot from the middle, so a card resting
 * there stays.
 */
export class EdgeScroll {
  readonly #half: number
  readonly #pitch: number
  /** Where the finger took the card, from the middle of the screen (px). */
  readonly #from: number
  /** Where it is now, and how far it has been each way. */
  #x: number
  #left: number
  #right: number
  #waitedMs = 0

  /** A finger at `x` px from the middle takes a card from a strip with slots `pitch` px apart. */
  constructor(width: number, pitch: number, x: number) {
    this.#half = width / 2
    this.#pitch = pitch
    this.#from = x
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

  /** How deep in the zone the finger is: from 0, where it starts, to 1 at the edge. */
  get #depth(): number {
    const start = this.#zoneStart(Math.sign(this.#x))
    const depth = (Math.abs(this.#x) - start) / (this.#half - start)
    return Math.min(1, Math.max(0, depth))
  }

  /**
   * How far from the middle the zone on `side` starts: past the finger's place with the card one
   * slot over, which is further out for a finger that took the card toward `side` of its middle.
   * That place may be off the screen, so the outermost part, where no press starts, always scrolls.
   */
  #zoneStart(side: number): number {
    const rest = this.#pitch + Math.max(0, side * this.#from)
    return Math.min(rest + SwipeConst.AxisIntentPx, this.#half - SwipeConst.EdgeGuardPx)
  }
}
