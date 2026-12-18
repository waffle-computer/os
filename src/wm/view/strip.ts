import { cardPitch, type StripPose } from './cards'
import { Spring, SpringPreset, type SpringParams } from './spring'

/** Rest tolerances: progress and slots are unitless, the lift is in px. */
const PROGRESS_REST = 0.001
const SLOT_REST = 0.001
const PX_REST = 0.5
const MS_PER_SECOND = 1000

/** Where the strip settles. */
export interface StripTarget {
  readonly progress: number
  readonly slot: number
}

/** How fast the strip moves, per ms: progress, slots and px of lift. */
export interface StripVelocity extends StripTarget {
  readonly y: number
}

/** Cards on their way to new places: how far off each slot's card started, and how much is left. */
interface Slide {
  readonly moves: readonly number[]
  /** From 1, where the cards were drawn, to 0, in their places. */
  readonly left: Spring
}

/**
 * The phone strip's motion state: three springs for the shared pose (progress, centred slot,
 * lift) and one per card being flicked. A grab freezes the pose where it is drawn; a release
 * hands the finger's velocity to the settle, so motion is continuous and interruptible.
 */
export class StripMotion {
  readonly progress = new Spring(0, SpringPreset.Gesture, PROGRESS_REST)
  readonly slot = new Spring(0, SpringPreset.Gesture, SLOT_REST)
  readonly y = new Spring(0, SpringPreset.Gesture, PX_REST)
  readonly lifts = new Map<string, Spring>()
  #slide: Slide | null = null

  get pose(): StripPose {
    return { progress: this.progress.value, slot: this.slot.value, y: this.y.value }
  }

  get resting(): boolean {
    const lifts = Array.from(this.lifts.values())
    return (
      this.progress.resting &&
      this.slot.resting &&
      this.y.resting &&
      this.#slide === null &&
      lifts.every((lift) => lift.resting)
    )
  }

  /** Holds the pose still where it is drawn (a press may turn into a drag). */
  hold(): void {
    for (const spring of [this.progress, this.slot, this.y]) spring.retarget(spring.value, 0)
  }

  /**
   * Settles on `target`, carrying `velocity` into the springs, or keeping each spring's own
   * velocity without one.
   */
  settle(target: StripTarget, velocity: StripVelocity | null, params?: SpringParams): void {
    const speed = (perMs: number | undefined) =>
      perMs === undefined ? undefined : perMs * MS_PER_SECOND
    this.progress.retarget(target.progress, speed(velocity?.progress), params)
    this.slot.retarget(target.slot, speed(velocity?.slot), params)
    this.y.retarget(0, speed(velocity?.y), params)
  }

  /** Puts the strip at rest on `target` at once. */
  jump(target: StripTarget): void {
    this.progress.jump(target.progress)
    this.slot.jump(target.slot)
    this.y.jump(0)
    this.#slide = null
    for (const lift of this.lifts.values()) lift.jump(lift.target)
  }

  /** Starts every slot's card `moves` slots from its place, to slide into it. */
  slide(moves: readonly number[]): void {
    const left = new Spring(1, SpringPreset.Gesture, SLOT_REST)
    left.retarget(0, 0)
    this.#slide = { moves, left }
  }

  /** How far, in slots, the card in `slot` is drawn from its place while cards slide. */
  slideOf(slot: number): number {
    const slide = this.#slide
    return slide ? (slide.moves[slot] ?? 0) * slide.left.value : 0
  }

  /** The lift (px) of card `id`. */
  liftOf(id: string): number {
    return this.lifts.get(id)?.value ?? 0
  }

  /** Moves every slot value by `delta`, when cards were inserted or removed before them. */
  shift(delta: number): void {
    if (delta === 0) return
    this.slot.value += delta
    this.slot.target += delta
  }

  lift(id: string): Spring {
    const existing = this.lifts.get(id)
    if (existing) return existing
    const spring = new Spring(0, SpringPreset.Gesture, PX_REST)
    this.lifts.set(id, spring)
    return spring
  }

  /** Steps every spring; returns whether anything still moves. */
  step(dtMs: number): boolean {
    let moving = false
    for (const spring of [this.progress, this.slot, this.y]) {
      if (spring.step(dtMs)) moving = true
    }
    for (const lift of this.lifts.values()) {
      if (lift.step(dtMs)) moving = true
    }
    if (this.#slide?.left.step(dtMs)) moving = true
    else this.#slide = null
    return moving
  }

  /** The px distance between neighbouring cards at the current progress. */
  pitch(width: number): number {
    return cardPitch(width, this.progress.value)
  }
}
