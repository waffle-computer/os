import { clientGets } from './input-events'
import type { Page } from './page-harness'
import type { Random } from './seeded-random'
import type { ModelSurface, Shown, WaylandModel } from './wayland-model'

const LEFT_HELD = { buttons: 1 }
const TOUCH = { pointerType: 'touch', pointerId: 5 }
const SCROLL = 3

interface Point {
  readonly x: number
  readonly y: number
}

interface Touch {
  readonly root: number
  readonly on: ModelSurface
}

/** Something the user does, and what the client must hear of it. */
interface Step {
  readonly what: string
  readonly act: () => void
  readonly expected: readonly string[]
}

const inSurface = (point: Point, at: Shown) => `${point.x - at.x},${point.y - at.y}`

/**
 * Moves, presses, scrolls and touches windows and popups at random, and checks what the client
 * hears. A button or a finger may stay down while the client changes its surfaces.
 */
export class InputFuzz {
  readonly #page: Page
  readonly #model: WaylandModel
  readonly #random: Random
  /** The window or popup the pointer is in, and the surface that has it there. */
  #root: number | null = null
  #focus: ModelSurface | null = null
  /** Where in that surface the client last heard the pointer to be. */
  #heardAt = ''
  #held: { readonly delivered: boolean } | null = null
  /** The surface that was pressed went away, and the button is still down. */
  #lost = false
  #touch: Touch | null = null

  constructor(page: Page, model: WaylandModel, random: Random) {
    this.#page = page
    this.#model = model
    this.#random = random
  }

  /** A window or popup that closes ends all input in it. */
  rootCloses(id: number): void {
    if (this.#touch?.root === id) this.#touch = null
    if (this.#root !== id) return
    this.#root = null
    this.#focus = null
    this.#held = null
    this.#lost = false
  }

  /** Does one thing in one of the mapped windows and popups. Returns what it was. */
  async probe(roots: readonly number[]): Promise<string> {
    if (roots.length === 0) return '(nothing to point at)'
    const { chance, pick } = this.#random
    const step = chance(0.25) ? this.#touchStep(pick(roots)) : this.#pointerStep(pick(roots))
    const { what, act, expected } = step
    const heard = await clientGets(this.#page, act)
    if (JSON.stringify(heard) === JSON.stringify(expected)) return `(${what})`
    throw new Error(`${what}: the client hears ${heard.join(', ')}, not ${expected.join(', ')}`)
  }

  /** Anywhere at times, but mostly in a subsurface, if one shows. */
  #pickPoint(root: number): Point {
    const { below, chance, pick } = this.#random
    if (chance(0.2)) return { x: below(30) - 6, y: below(30) - 6 }
    const shown = this.#model.shown(root)
    const subsurfaces = shown.filter(({ surface }) => surface.id !== root)
    const { x, y, size } = pick(subsurfaces.length > 0 ? subsurfaces : shown)
    return { x: x + below(size), y: y + below(size) }
  }

  /** A button stays down for several steps, and the pointer in the window it was pressed in. */
  #pointerStep(anyRoot: number): Step {
    const root = this.#held ? this.#root! : anyRoot
    const point = this.#pickPoint(root)
    const move = () => this.#move(root, point)
    const scroll = () => this.#point('wheel', root, point, () => [`scroll ${SCROLL}`])
    const press = () => this.#press(root, point)
    const release = () => this.#release(root, point)
    const steps = this.#held ? [move, move, scroll, release] : [move, scroll, press, press]
    return this.#random.pick(steps)()
  }

  #touchStep(anyRoot: number): Step {
    const touch = this.#touch
    if (touch) return this.#dragTouch(touch, this.#pickPoint(touch.root))
    return this.#startTouch(anyRoot, this.#pickPoint(anyRoot))
  }

  /** A move is always reported, also one to the place that was reported last. */
  #move(root: number, point: Point): Step {
    return this.#point('pointermove', root, point, (at, heard) => {
      const motion = `motion to ${inSurface(point, at)}`
      return heard.at(-1) === motion ? [] : [motion]
    })
  }

  #press(root: number, point: Point): Step {
    const step = this.#point('pointerdown', root, point, () => ['press'], LEFT_HELD)
    this.#held = { delivered: this.#focus !== null }
    return step
  }

  /** An event of the pointer, which first enters the surface that is under it. */
  #point(
    type: string,
    root: number,
    point: Point,
    then: (at: Shown, heard: readonly string[]) => readonly string[],
    init = this.#held ? LEFT_HELD : {},
  ): Step {
    const old = this.#root
    const events = this.#enterRoot(root)
    const at = this.#refocus(point, events)
    if (at) events.push(...then(at, events))
    return {
      what: `${type} at ${point.x},${point.y} of ${root}`,
      expected: events,
      act: () => {
        if (old !== null && old !== root) this.#page.pointer('pointerleave', old, 0, 0)
        this.#page.pointer(type, root, point.x, point.y, { ...init, deltaY: SCROLL })
      },
    }
  }

  #release(root: number, point: Point): Step {
    const events: string[] = []
    if (this.#held?.delivered && this.#focus && this.#refocus(point, events)) events.push('release')
    this.#held = null
    this.#lost = false
    this.#refocus(point, events)
    return {
      what: `pointerup at ${point.x},${point.y} of ${root}`,
      expected: events,
      act: () => this.#page.pointer('pointerup', root, point.x, point.y),
    }
  }

  #enterRoot(root: number): string[] {
    const left = this.#root === root ? null : this.#focus
    if (this.#root !== root) this.#focus = null
    this.#root = root
    return left?.alive ? [`leave ${left.id}`] : []
  }

  /**
   * Works out which surface has the pointer now, and where: that may have changed under a pointer
   * that did not move. A surface that is destroyed is not left.
   */
  #refocus(point: Point, events: string[]): Shown | null {
    const previous = this.#focus
    const at = this.#target(point)
    const heardAt = this.#heardAt
    this.#focus = at?.surface ?? null
    this.#heardAt = at ? inSurface(point, at) : ''
    if (previous === this.#focus) {
      if (at && heardAt !== this.#heardAt) events.push(`motion to ${this.#heardAt}`)
      return at
    }
    if (previous?.alive) events.push(`leave ${previous.id}`)
    if (at) events.push(`enter ${at.surface.id} at ${inSurface(point, at)}`)
    return at
  }

  #target({ x, y }: Point): Shown | null {
    if (this.#lost) return null
    if (!this.#held || !this.#focus) return this.#model.inputAt(this.#root!, x, y)
    const pressed = this.#find(this.#root!, this.#focus)
    this.#lost = pressed === null
    return pressed
  }

  #find(root: number, surface: ModelSurface): Shown | null {
    return this.#model.shown(root).find((shown) => shown.surface === surface) ?? null
  }

  #startTouch(root: number, point: Point): Step {
    const at = this.#model.inputAt(root, point.x, point.y)
    if (at) this.#touch = { root, on: at.surface }
    return {
      what: `touch at ${point.x},${point.y} of ${root}`,
      expected: at ? [`touch ${at.surface.id} at ${inSurface(point, at)}`] : [],
      act: () => this.#page.pointer('pointerdown', root, point.x, point.y, TOUCH),
    }
  }

  #dragTouch({ root, on }: Touch, point: Point): Step {
    const isLast = this.#random.chance(0.3)
    if (isLast) this.#touch = null
    const at = isLast ? null : this.#find(root, on)
    const moved = at ? [`touch to ${inSurface(point, at)}`] : []
    return {
      what: `${isLast ? 'end' : 'drag'} the touch on ${on.id} at ${point.x},${point.y} of ${root}`,
      expected: isLast ? ['touch up'] : moved,
      act: () =>
        this.#page.pointer(isLast ? 'pointerup' : 'pointermove', root, point.x, point.y, TOUCH),
    }
  }
}
