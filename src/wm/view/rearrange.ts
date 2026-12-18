import type { WindowRect } from '../contract'
import { moveBefore } from '../engine/order'
import { rubberband, type Point } from '../sensors/swipe'
import { CardConst, cardPitch, cardScale, raisedScale, type StripZoom } from './cards'
import { cardZones, EdgeScroll } from './edge-scroll'
import type { StripMotion } from './strip'
import { keepHeld } from './strip-order'

/**
 * A held card changes places this far (in slots) past the halfway point, so a finger resting right
 * on it does not send the card beside it back and forth.
 */
const SWAP_AT = 0.5 + 0.04
const MS_PER_SECOND = 1000
/** The strip under a held card, once it has zoomed out. */
const ZOOMED_OUT: StripZoom = { progress: 1, zoom: 1 }

/** A card as a finger picks it up. */
export interface PickUp {
  readonly app: WindowRect
  /** The windows in strip order, `id` among them. */
  readonly order: readonly string[]
  readonly id: string
  /** Where the finger is, from the middle of the app (px). */
  readonly finger: Point
  /** Whether motion plays. */
  readonly animated: boolean
}

/**
 * One card held by a finger. It stays under the finger while the strip zooms out around the point
 * it was picked up at, the other cards make room as it passes them, and the strip scrolls near the
 * screen's edges. The order is provisional: the phone view tells the engine once, on a drop.
 */
export class Rearrange {
  readonly id: string
  readonly #motion: StripMotion
  readonly #app: WindowRect
  readonly #animated: boolean
  /** Where the finger took the card, from the middle of the app, and from the card's own (unscaled). */
  readonly #finger: Point
  readonly #grip: Point
  readonly #edges: EdgeScroll
  #order: readonly string[]
  /**
   * The place in the strip, in slots, that stands where the card was picked up. It moves only as
   * the strip scrolls, or windows come and go before it.
   */
  #origin: number
  /** How far the finger has moved since (px). */
  #dx = 0
  #dy = 0

  constructor(motion: StripMotion, { app, order, id, finger, animated }: PickUp) {
    this.id = id
    this.#motion = motion
    this.#app = app
    this.#animated = animated
    this.#order = order
    this.#origin = order.indexOf(id)
    const { pose } = motion
    const scale = cardScale(pose)
    const x = (this.#origin - pose.slot) * cardPitch(app.width, pose)
    this.#finger = finger
    this.#grip = { x: (finger.x - x) / scale, y: (finger.y - pose.y) / scale }
    const zones = cardZones(app.width, cardPitch(app.width, ZOOMED_OUT))
    this.#edges = new EdgeScroll(app.width, finger.x, zones)
    motion.pickUp(id)
    if (!animated) motion.land()
    this.#follow()
  }

  /** The windows in the order their cards stand in now. */
  get order(): readonly string[] {
    return this.#order
  }

  /** The finger is (`dx`, `dy`) px from where it picked the card up. */
  move(dx: number, dy: number): void {
    this.#dx = dx
    this.#dy = dy
    this.#edges.move(this.#finger.x + dx)
    this.#follow()
  }

  /** Advances by a frame, after the springs; returns whether the strip scrolls on. */
  step(dtMs: number): boolean {
    const asked = this.#edges.step(dtMs)
    const { side } = this.#edges
    const left = this.#unseen(side)
    this.#origin += side * Math.min(asked, left)
    this.#follow()
    return left > asked
  }

  /** The windows changed around the held one: `next` is the engine's order. */
  windowsChanged(next: readonly string[]): void {
    const prev = this.#order
    this.#order = keepHeld(prev, next, this.id)
    const shift = this.#order.indexOf(this.id) - prev.indexOf(this.id)
    this.#origin += shift
    this.#reorder(prev, shift)
    this.#follow()
  }

  /** Lets go: the card lands in its slot, carrying the finger's `speed` sideways (px/ms). */
  drop(speed: number): void {
    const { asides, lifts, raises, pose } = this.#motion
    const pitch = cardPitch(this.#app.width, pose)
    asides.of(this.id).retarget(0, (speed * MS_PER_SECOND) / pitch)
    lifts.of(this.id).retarget(0, 0)
    raises.of(this.id).retarget(0)
  }

  /** Gives up: every card returns to its place in `order`. */
  putBack(order: readonly string[]): void {
    const prev = this.#order
    this.#order = order
    this.#reorder(prev, 0)
    this.drop(0)
  }

  /** Draws the strip and the held card for where the finger is, and makes room where that is. */
  #follow(): void {
    const { id } = this
    const { slot, y, pose, asides, lifts, raises } = this.#motion
    const scale = cardScale(pose)
    const pitch = cardPitch(this.#app.width, pose)
    const { x: fx, y: fy } = this.#finger
    const grip = this.#grip
    // The strip zooms about the point the card was picked up at.
    slot.jump(this.#origin - (fx - grip.x * scale) / pitch)
    y.jump(fy - grip.y * scale)
    this.#makeRoom(this.#origin + this.#dx / pitch)
    const held = scale * raisedScale(raises.value(id))
    const x = fx + this.#dx - grip.x * held
    const drift = rubberband(this.#dy, this.#app.height * CardConst.RearrangeScale)
    asides.of(id).jump(slot.value + x / pitch - this.#order.indexOf(id))
    lifts.of(id).jump(fy + drift - grip.y * held - y.value)
  }

  /** Moves the held card to the slot nearest to `at`, once that is past the one it is in. */
  #makeRoom(at: number): void {
    const prev = this.#order
    const from = prev.indexOf(this.id)
    const to = Math.min(Math.max(Math.round(at), 0), prev.length - 1)
    if (to === from || Math.abs(at - from) <= SWAP_AT) return
    const others = prev.filter((id) => id !== this.id)
    this.#order = moveBefore(prev, this.id, others[to] ?? null)
    this.#reorder(prev, 0)
  }

  /** The other cards head for their places in the new order, at once without motion. */
  #reorder(prev: readonly string[], shift: number): void {
    this.#motion.reorder(prev, this.#order, shift)
    if (!this.#animated) this.#motion.asides.land()
  }

  /** How far the strip can scroll toward `side` until the last window there is all on screen. */
  #unseen(side: number): number {
    if (side === 0) return 0
    const { pose } = this.#motion
    const { width } = this.#app
    const reach = (width * (1 - cardScale(pose))) / 2 / cardPitch(width, pose)
    const last = this.#order.length - 1
    return Math.max(0, side > 0 ? last - reach - pose.slot : pose.slot - reach)
  }
}
