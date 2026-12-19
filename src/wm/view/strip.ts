import { CardSprings, type CardKey } from './card-springs'
import type { CardAway, StripPose } from './cards'
import { Spring, SpringPreset, type SpringParams } from './spring'

/** Rest tolerances: pulls and lifts are in px; the rest are unitless. */
const UNIT_REST = 0.001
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

/** Every card of a strip of windows `order`: theirs, then `+ Term`. */
export function cardsOf(order: readonly string[]): readonly CardKey[] {
  const cards: CardKey[] = order.slice()
  cards.push(null)
  return cards
}

/**
 * The phone strip's motion state: springs for the shared pose (progress, zoom, look, centred slot, lift),
 * and for each card that is away from its place. A grab freezes the pose where it is drawn; a
 * release hands the finger's velocity to the settle, so motion is continuous and interruptible.
 */
export class StripMotion {
  readonly progress = new Spring(0, SpringPreset.Gesture, UNIT_REST)
  readonly zoom = new Spring(0, SpringPreset.Zoom, UNIT_REST)
  readonly slot = new Spring(0, SpringPreset.Gesture, UNIT_REST)
  readonly y = new Spring(0, SpringPreset.Gesture, PX_REST)
  /** How far the picker has come from its last look to this one. */
  readonly morph = new Spring(1, SpringPreset.Zoom, UNIT_REST)
  /** How many slots beside its own each card is drawn, on its way there. */
  readonly asides = new CardSprings(SpringPreset.Gesture, UNIT_REST)
  /** How far (px) each card is pulled sideways from there: the one a finger holds. */
  readonly pulls = new CardSprings(SpringPreset.Gesture, PX_REST)
  /** How far (px) each card is off the strip: lifted to close it, or held. */
  readonly lifts = new CardSprings(SpringPreset.Gesture, PX_REST)
  /** How far each card is raised above the others, from 0 to 1. */
  readonly raises = new CardSprings(SpringPreset.Raise, UNIT_REST)
  readonly #shared: readonly Spring[] = [this.progress, this.zoom, this.slot, this.y, this.morph]
  readonly #cards: readonly CardSprings[] = [this.asides, this.pulls, this.lifts, this.raises]
  #raised: CardKey = null

  get pose(): StripPose {
    const { progress, zoom, morph, slot, y } = this
    return {
      progress: progress.value,
      zoom: zoom.value,
      morph: morph.value,
      slot: slot.value,
      y: y.value,
    }
  }

  get resting(): boolean {
    return (
      this.#shared.every((spring) => spring.resting) && this.#cards.every((cards) => cards.resting)
    )
  }

  /** The card raised above the others: the last one picked up, until it is back in its place. */
  get raised(): CardKey {
    return this.#raised
  }

  /** How card `key` is drawn apart from its place in the strip. */
  away(key: CardKey): CardAway {
    return {
      aside: this.asides.value(key),
      pull: this.pulls.value(key),
      lift: this.lifts.value(key),
      raise: this.raises.value(key),
    }
  }

  /** Holds the pose still where it is drawn (a press may turn into a drag). */
  hold(): void {
    for (const spring of [this.progress, this.zoom, this.slot, this.y]) {
      spring.retarget(spring.value, 0)
    }
  }

  /** The picker changes looks: every card goes from where the last one drew it. */
  changeLook(): void {
    this.morph.jump(0)
    this.morph.retarget(1)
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
    this.zoom.retarget(0)
  }

  /** Puts the strip at rest on `target` at once. */
  jump(target: StripTarget): void {
    this.settle(target, null)
    this.land()
  }

  /** Puts everything where it is heading at once. */
  land(): void {
    for (const spring of this.#shared) spring.jump(spring.target)
    for (const cards of this.#cards) cards.land()
    this.#lower()
  }

  /** The strip of no windows at all. */
  reset(): void {
    for (const spring of this.#shared) spring.jump(0)
    this.morph.jump(1)
    for (const cards of this.#cards) cards.clear()
    this.#lower()
  }

  /** Raises card `key` and zooms the overview out around it. */
  pickUp(key: CardKey): void {
    this.progress.retarget(1)
    this.zoom.retarget(1)
    this.raises.of(key).retarget(1)
    this.#raised = key
  }

  /**
   * The windows `prev` now stand in the order `next`, with the strip `shift` slots further along:
   * every card heads for its place from where it was drawn. A new card starts in its place.
   */
  reorder(prev: readonly string[], next: readonly string[], shift: number): void {
    this.shift(shift)
    const before = cardsOf(prev)
    for (const [slot, key] of cardsOf(next).entries()) {
      const was = before.indexOf(key)
      const moved = was - slot + shift
      if (was < 0 || moved === 0) continue
      const aside = this.asides.of(key)
      aside.value += moved
      aside.target = 0
    }
  }

  /** Moves every slot value by `delta`, when cards were inserted or removed before them. */
  shift(delta: number): void {
    if (delta === 0) return
    this.slot.value += delta
    this.slot.target += delta
  }

  /** A successor with the same ID must start without the old card's pose. */
  retire(id: string): void {
    for (const cards of this.#cards) cards.delete(id)
    this.#lower()
  }

  /** Drops what was kept for windows that are gone. */
  forget(live: ReadonlySet<string>): void {
    for (const cards of this.#cards) {
      for (const key of cards.keys) if (key !== null && !live.has(key)) cards.delete(key)
    }
    this.#lower()
  }

  /** Steps every spring; returns whether anything still moves. */
  step(dtMs: number): boolean {
    let moving = false
    for (const spring of this.#shared) if (spring.step(dtMs)) moving = true
    for (const cards of this.#cards) if (cards.step(dtMs)) moving = true
    this.#lower()
    return moving
  }

  /** The raised card stands among the others again once all of it has landed. */
  #lower(): void {
    if (this.#cards.every((cards) => !cards.has(this.#raised))) this.#raised = null
  }
}
