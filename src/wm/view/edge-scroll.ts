import { SwipeConst } from '../sensors/swipe'

/** How the strip scrolls for a pointer that holds a card or a window near a side edge. */
export const EdgeScrollConst = {
  /** The pointer rests near the edge this long before the strip scrolls. */
  DelayMs: 100,
  /** The speed with a finger that holds a card right on the edge, in cards per second. */
  CardsPerSecond: 4,
  /** How wide the zone along an edge is, at most. */
  ZonePx: 44,
  /** A finger may go this much further than it takes to move the card one place. */
  RestPx: 16,
} as const

const MS_PER_SECOND = 1000

/** The zones along both side edges, which scroll a strip that is measured in px or in cards. */
export interface EdgeZones {
  /** How much of the strip goes by in a second with the pointer right on the edge. */
  readonly topSpeed: number
  /**
   * How far from the middle the zone on `side` starts (px): 1 for the right, -1 for the left.
   * The pointer took what it holds `from` px from the middle.
   */
  start(side: number, from: number): number
}

/**
 * The zones for a finger that holds a card, which moves one place over once the finger has gone
 * `place` px. They start past where it has, so a card that just took the next place stays there.
 * That is further out for a finger that took the card toward `side` of its middle, and may be off
 * the screen, so the outermost part, where no press starts, always scrolls.
 */
export function cardZones(width: number, place: number): EdgeZones {
  const { CardsPerSecond, RestPx, ZonePx } = EdgeScrollConst
  return {
    topSpeed: CardsPerSecond,
    start: (side, from) => {
      const moved = Math.max(0, side * from) + place + RestPx
      const start = Math.max(moved, width / 2 - ZonePx)
      return Math.min(start, width / 2 - SwipeConst.EdgeGuardPx)
    },
  }
}

/**
 * Edge scrolling while something is held. Speed grows with the square of how deep in an edge's zone
 * the pointer is (hello-pangea/dnd), it starts after a short delay (niri), and an edge the pointer
 * never moved toward stays still (dnd-kit), so what is picked up beside one does not run away.
 */
export class EdgeScroll {
  readonly #half: number
  readonly #zones: EdgeZones
  /** Where the pointer took what it holds, from the middle of the screen (px). */
  readonly #from: number
  /** Where it is now, and how far it has been each way. */
  #x: number
  #left: number
  #right: number
  #waitedMs = 0

  /** A pointer takes something `x` px from the middle of a screen `width` px wide. */
  constructor(width: number, x: number, zones: EdgeZones) {
    this.#half = width / 2
    this.#zones = zones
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

  /** The way the pointer asks the strip to scroll: 1 for what is on the right, -1 for the left. */
  get side(): number {
    const side = Math.sign(this.#x)
    const toward = side > 0 ? this.#x - this.#left : this.#right - this.#x
    return this.#depth > 0 && toward >= SwipeConst.AxisIntentPx ? side : 0
  }

  /** How much of the strip goes by in the next `dtMs`, however it is cut into frames. */
  step(dtMs: number): number {
    if (this.side === 0) {
      this.#waitedMs = 0
      return 0
    }
    const waited = this.#waitedMs + dtMs
    const scrolling = Math.min(dtMs, Math.max(0, waited - EdgeScrollConst.DelayMs))
    this.#waitedMs = waited
    const speed = this.#zones.topSpeed * this.#depth ** 2
    return (speed * scrolling) / MS_PER_SECOND
  }

  /** How deep in the zone the pointer is: from 0, where it starts, to 1 at the edge. */
  get #depth(): number {
    const start = this.#zones.start(Math.sign(this.#x), this.#from)
    const depth = (Math.abs(this.#x) - start) / (this.#half - start)
    return Math.min(1, Math.max(0, depth))
  }
}
