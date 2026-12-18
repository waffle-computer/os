import { Spring, type SpringParams } from './spring'

/** A card in the strip: a window's, or the `+ Term` card (`null`). */
export type CardKey = string | null

/**
 * One property of every card in the strip: 0 for a card in its place, and a spring for each one
 * that is away from it.
 */
export class CardSprings {
  readonly #springs = new Map<CardKey, Spring>()
  readonly #params: SpringParams
  readonly #restDelta: number

  constructor(params: SpringParams, restDelta: number) {
    this.#params = params
    this.#restDelta = restDelta
  }

  get resting(): boolean {
    return Array.from(this.#springs.values()).every((spring) => spring.resting)
  }

  /** The cards away from their places. */
  get keys(): readonly CardKey[] {
    return Array.from(this.#springs.keys())
  }

  get(key: CardKey): Spring | undefined {
    return this.#springs.get(key)
  }

  /** Whether `key` is away from its place. */
  has(key: CardKey): boolean {
    return this.#springs.has(key)
  }

  value(key: CardKey): number {
    return this.#springs.get(key)?.value ?? 0
  }

  /** The spring of `key`; a card that had none rests in its place. */
  of(key: CardKey): Spring {
    const existing = this.#springs.get(key)
    if (existing) return existing
    const spring = new Spring(0, this.#params, this.#restDelta)
    this.#springs.set(key, spring)
    return spring
  }

  /** Puts `key` in its place at once; returns whether it was away from it. */
  delete(key: CardKey): boolean {
    return this.#springs.delete(key)
  }

  clear(): void {
    this.#springs.clear()
  }

  /** Puts every card where it is heading at once. */
  land(): void {
    for (const [key, spring] of Array.from(this.#springs)) this.#land(key, spring)
  }

  /** Steps every spring; returns whether any still moves. */
  step(dtMs: number): boolean {
    let moving = false
    for (const [key, spring] of Array.from(this.#springs)) {
      if (spring.step(dtMs)) moving = true
      else this.#land(key, spring)
    }
    return moving
  }

  /** A card back in its place needs no spring. */
  #land(key: CardKey, spring: Spring): void {
    if (spring.target === 0) this.#springs.delete(key)
    else spring.jump(spring.target)
  }
}
