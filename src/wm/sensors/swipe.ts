import type { Point } from '../engine/geometry'

export type { Point }

/**
 * Pure gesture math for the phone's home handle and overview: niri's `SwipeTracker` (a short
 * history of moves gives the release velocity and where the motion would coast to), the iOS
 * rubberband, and the release decisions. Times are milliseconds, distances CSS pixels.
 */
export const SwipeConst = {
  /** Moves older than this, measured from the release, say nothing about its velocity. */
  HistoryMs: 150,
  /** Per-millisecond velocity decay used to project where a release coasts to (niri). */
  Deceleration: 0.997,
  /** A press becomes a drag, and picks its axis, past this distance. */
  AxisIntentPx: 8,
  /** A press that stays inside that distance this long is a hold. */
  HoldMs: 400,
  /** Presses this close to the left or right screen edge belong to the browser's back swipe. */
  EdgeGuardPx: 20,
  /** iOS rubberband constant (use-gesture, Nathan Gitter). */
  Rubberband: 0.55,
  /** The share of its dimension a rubberband is taken to reach when undoing it. */
  RubberbandReach: 0.99,
  /** A flick: faster than this… */
  FlickSpeedPxPerMs: 0.5,
  /** …over more than this distance… */
  FlickDistancePx: 50,
  /** …in a gesture no longer than this. */
  FlickMs: 250,
  /** The handle opens the overview when its release coasts past this share of the height. */
  OverviewFraction: 0.28,
  /** A card closes when its release coasts past this share of the card's height. */
  CloseFraction: 0.5,
} as const

/** One move: its travel and the times it started and ended. */
interface Sample {
  readonly dx: number
  readonly dy: number
  readonly from: number
  readonly time: number
}

const ORIGIN: Point = { x: 0, y: 0 }

/** Release velocity and projected landing point from the last 150 ms of moves (niri). */
export class SwipeTracker {
  #samples: Sample[] = []
  #last: Point | null = null
  #lastTime = -Infinity

  /** Records the pointer at `point` (any fixed origin) at `time`; earlier times are ignored. */
  push(point: Point, time: number): void {
    if (time < this.#lastTime) return
    const last = this.#last
    const from = this.#lastTime
    this.#last = point
    this.#lastTime = time
    if (last) this.#samples.push({ dx: point.x - last.x, dy: point.y - last.y, from, time })
    this.#trim(time)
  }

  /** Drops the moves so far: only those that follow count toward the velocity. */
  forget(): void {
    this.#samples = []
  }

  /** Velocity in px/ms at `now`; a finger that rested before lifting has none. */
  velocity(now: number = this.#lastTime): Point {
    this.#trim(now)
    const first = this.#samples[0]
    const last = this.#samples.at(-1)
    if (!first || !last) return ORIGIN
    const span = Math.max(now, last.time) - first.from
    if (span <= 0) return ORIGIN
    let dx = 0
    let dy = 0
    for (const sample of this.#samples) {
      dx += sample.dx
      dy += sample.dy
    }
    return { x: dx / span, y: dy / span }
  }

  /** Keeps the moves that started inside the history. */
  #trim(now: number): void {
    const cutoff = now - SwipeConst.HistoryMs
    const keep = this.#samples.findIndex((sample) => sample.from >= cutoff)
    this.#samples = keep < 0 ? [] : this.#samples.slice(keep)
  }
}

/** Where a value moving at `velocity` (per ms) comes to rest under niri's deceleration. */
export function project(position: number, velocity: number): number {
  return position - velocity / Math.log(SwipeConst.Deceleration)
}

/** iOS rubberband: `overshoot` past a bound, damped against `dimension`. */
export function rubberband(overshoot: number, dimension: number): number {
  const c = SwipeConst.Rubberband
  const sign = Math.sign(overshoot)
  const d = Math.abs(overshoot)
  return (sign * (d * dimension * c)) / (dimension + c * d)
}

/** `value` inside `[min, max]`, rubberbanded outside it. */
export function rubberClamp(value: number, min: number, max: number, dimension: number): number {
  if (value < min) return min + rubberband(value - min, dimension)
  if (value > max) return max + rubberband(value - max, dimension)
  return value
}

/**
 * The overshoot that `rubberband` draws `drawn` px past a bound: its inverse. A rubberband never
 * reaches `dimension`; anything drawn further is taken as drawn at `RubberbandReach` of it.
 */
export function unrubberband(drawn: number, dimension: number): number {
  const c = SwipeConst.Rubberband
  const d = Math.min(Math.abs(drawn), dimension * SwipeConst.RubberbandReach)
  return (Math.sign(drawn) * d * dimension) / (c * (dimension - d))
}

/** The value that `rubberClamp` draws at `drawn`: its inverse. */
export function unrubberClamp(drawn: number, min: number, max: number, dimension: number): number {
  if (drawn < min) return min + unrubberband(drawn - min, dimension)
  if (drawn > max) return max + unrubberband(drawn - max, dimension)
  return drawn
}

export const GestureAxis = {
  X: 'x',
  Y: 'y',
} as const

export type GestureAxisValue = (typeof GestureAxis)[keyof typeof GestureAxis]

/** The axis a drag commits to once it passes `AxisIntentPx`, or `null` before then. */
export function axisIntent(dx: number, dy: number): GestureAxisValue | null {
  if (Math.hypot(dx, dy) < SwipeConst.AxisIntentPx) return null
  return Math.abs(dx) > Math.abs(dy) ? GestureAxis.X : GestureAxis.Y
}

/** A drag that ended: its travel, release velocity (px/ms) and how long it lasted. */
export interface SwipeRelease {
  readonly dx: number
  readonly dy: number
  readonly velocity: Point
  readonly durationMs: number
}

/** A fast, short flick toward negative y (up the screen) past the flick distance. */
export function isFlickUp(release: SwipeRelease): boolean {
  return (
    release.durationMs <= SwipeConst.FlickMs &&
    -release.dy > SwipeConst.FlickDistancePx &&
    -release.velocity.y > SwipeConst.FlickSpeedPxPerMs
  )
}

/**
 * The handle opens the overview on a flick up, or a release that coasts past 28 % of the height. One
 * more up than sideways only has to coast past `travel`, where the cards reach the overview's size.
 */
export function opensOverview(release: SwipeRelease, height: number, travel: number): boolean {
  const { dx, dy, velocity } = release
  const coast = -project(dy, velocity.y)
  const upward = Math.abs(dy) > Math.abs(dx)
  return (
    isFlickUp(release) || coast > height * SwipeConst.OverviewFraction || (upward && coast > travel)
  )
}

/** A card dragged up in the overview closes on a flick or a release that coasts past half of it. */
export function closesCard(release: SwipeRelease, cardHeight: number): boolean {
  const coastY = project(release.dy, release.velocity.y)
  return isFlickUp(release) || -coastY > cardHeight * SwipeConst.CloseFraction
}

/**
 * The snap point (niri) nearest where a strip released at `position` would coast to: `position`
 * and the result are in card slots, `velocity` in slots per ms.
 */
export function snapSlot(position: number, velocity: number, count: number): number {
  const landing = Math.round(project(position, velocity))
  return Math.min(Math.max(landing, 0), Math.max(0, count - 1))
}
