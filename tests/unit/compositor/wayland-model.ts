/**
 * The rules of `wl_surface` and `wl_subsurface`, written from the protocol text to check the
 * compositor against. It imports nothing from `src`, keeps every commit as its own step and works
 * out the screen from scratch each time, so that it is wrong in other ways than the compositor.
 */

export interface ModelRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** A role object: a surface that was destroyed and made a subsurface again has a new one. */
interface Role {
  readonly surface: ModelSurface
  readonly parent: ModelSurface
  synchronized: boolean
}

interface Placed {
  readonly role: Role
  readonly x: number
  readonly y: number
}

/** `null` stands for the parent itself. */
type Stack = readonly (Placed | null)[]

/** What a commit sets. A field that the client did not touch is `undefined`. */
export interface ModelChange {
  /** The size of the square buffer, or `null` to unmap. */
  readonly buffer?: number | null
  /** Where the surface takes input, or `null` for everywhere. */
  readonly input?: ModelRect | null
  /** What a window or popup sets as its window. */
  readonly geometry?: ModelRect
  readonly callback?: number
}

interface Commit {
  readonly surface: ModelSurface
  readonly change: ModelChange
  readonly stack: Stack
  /** The commits of subsurfaces that this one brings along. */
  readonly brings: readonly Commit[]
  applied: boolean
}

export interface ModelSurface {
  readonly id: number
  alive: boolean
  role: Role | null
  /** Every commit that is not applied yet, the oldest first. */
  waiting: Commit[]
  /** What the client asked for last, and what its commits have applied. */
  asked: Stack
  stack: Stack
  buffer: number | null
  input: ModelRect | null
  /** What the client set as the window, cut to what its surfaces covered at that moment. */
  geometry: ModelRect | null
}

export interface Shown {
  readonly surface: ModelSurface
  readonly size: number
  readonly x: number
  readonly y: number
}

function isSynchronized(surface: ModelSurface): boolean {
  const { role } = surface
  return role !== null && (role.synchronized || isSynchronized(role.parent))
}

function isCurrent(role: Role): boolean {
  return role.surface.role === role
}

function isTaken(commit: Commit): boolean {
  const { role } = commit.surface
  return role !== null && role.parent.waiting.some((other) => other.brings.includes(commit))
}

export class WaylandModel {
  readonly surfaces = new Map<number, ModelSurface>()
  /** The frame callbacks of commits that were applied. */
  readonly due = new Map<number, ModelSurface>()

  create(id: number): void {
    this.surfaces.set(id, {
      id,
      alive: true,
      role: null,
      waiting: [],
      asked: [null],
      stack: [null],
      buffer: null,
      input: null,
      geometry: null,
    })
  }

  get(id: number): ModelSurface {
    const surface = this.surfaces.get(id)
    if (!surface) throw new Error(`no surface ${id}`)
    return surface
  }

  commit(id: number, change: ModelChange): void {
    const surface = this.get(id)
    const brings = this.childrenOf(surface).flatMap((child) =>
      child.waiting.filter((commit) => !isTaken(commit)),
    )
    surface.waiting.push({ surface, change, stack: surface.asked, brings, applied: false })
    this.#applyWhatNothingHolds()
  }

  addSubsurface(id: number, parentId: number): void {
    const parent = this.get(parentId)
    const surface = this.get(id)
    surface.role = { surface, parent, synchronized: true }
    parent.asked = parent.asked.concat({ role: surface.role, x: 0, y: 0 })
  }

  move(id: number, x: number, y: number): void {
    const { role } = this.get(id)
    if (!role) return
    role.parent.asked = role.parent.asked.map((entry) =>
      entry?.role === role ? { role, x, y } : entry,
    )
  }

  /** Puts a subsurface next to a sibling, or next to the parent for `null`. */
  restack(id: number, siblingId: number | null, above: boolean): void {
    const { role } = this.get(id)
    if (!role) return
    const { parent } = role
    const entry = parent.asked.find((placed) => placed?.role === role)
    const others = parent.asked.filter((placed) => placed?.role !== role)
    const at = others.findIndex((placed) =>
      siblingId === null ? placed === null : placed?.role.surface.id === siblingId,
    )
    parent.asked = others.toSpliced(above ? at + 1 : at, 0, entry!)
  }

  setSynchronized(id: number, synchronized: boolean): void {
    const { role } = this.get(id)
    if (role) role.synchronized = synchronized
    this.#applyWhatNothingHolds()
  }

  removeSubsurface(id: number): void {
    const surface = this.get(id)
    const { role } = surface
    if (!role) return
    const isOther = (entry: Placed | null) => entry?.role !== role
    role.parent.asked = role.parent.asked.filter(isOther)
    role.parent.stack = role.parent.stack.filter(isOther)
    surface.role = null
    this.#applyWhatNothingHolds()
  }

  destroy(id: number): void {
    const surface = this.get(id)
    for (const child of this.childrenOf(surface)) this.removeSubsurface(child.id)
    surface.waiting = []
    this.removeSubsurface(id)
    surface.alive = false
    this.surfaces.delete(id)
  }

  childrenOf(surface: ModelSurface): ModelSurface[] {
    return Array.from(this.surfaces.values()).filter(({ role }) => role?.parent === surface)
  }

  isBelow(surface: ModelSurface, ancestor: ModelSurface): boolean {
    for (let at: ModelSurface | undefined = surface; at; at = at.role?.parent) {
      if (at === ancestor) return true
    }
    return false
  }

  /** What a window or popup shows, from the bottom to the top. */
  shown(id: number, x = 0, y = 0): Shown[] {
    const surface = this.get(id)
    const { buffer } = surface
    if (buffer === null) return []
    return surface.stack.flatMap((entry) => {
      if (entry === null) return [{ surface, size: buffer, x, y }]
      const { role } = entry
      return isCurrent(role) ? this.shown(role.surface.id, x + entry.x, y + entry.y) : []
    })
  }

  /** The window is what the client set, or else the smallest box around all that shows in it. */
  window(id: number): ModelRect {
    return this.get(id).geometry ?? this.#covered(id)
  }

  #covered(id: number): ModelRect {
    return boxAround(this.shown(id).map(({ x, y, size }) => ({ x, y, width: size, height: size })))
  }

  /** Every surface in a window or popup from the bottom to the top, also those that do not show. */
  placed(id: number): ModelSurface[] {
    const surface = this.get(id)
    return surface.stack.flatMap((entry) => {
      if (entry === null) return [surface]
      return isCurrent(entry.role) ? this.placed(entry.role.surface.id) : []
    })
  }

  /** The surface that takes input at a point of a window or popup. */
  inputAt(id: number, x: number, y: number): Shown | null {
    const hit = this.shown(id).findLast((shown) => {
      const inside = { x: 0, y: 0, width: shown.size, height: shown.size }
      const at = { x: x - shown.x, y: y - shown.y }
      const region = shown.surface.input
      return contains(inside, at) && (region === null || contains(region, at))
    })
    return hit ?? null
  }

  #applyWhatNothingHolds(): void {
    for (const surface of this.surfaces.values()) {
      if (isSynchronized(surface)) continue
      for (const commit of surface.waiting.slice()) this.#apply(commit)
    }
  }

  #apply(commit: Commit): void {
    if (commit.applied) return
    commit.applied = true
    const { surface, change } = commit
    surface.waiting = surface.waiting.filter((other) => other !== commit)
    if (change.buffer !== undefined) surface.buffer = change.buffer
    if (change.input !== undefined) surface.input = change.input
    if (change.callback !== undefined) this.due.set(change.callback, surface)
    surface.stack = commit.stack
    for (const brought of commit.brings) this.#apply(brought)
    if (change.buffer === null) surface.geometry = null
    if (change.geometry) surface.geometry = common(change.geometry, this.#covered(surface.id))
  }
}

export function boxAround(rects: readonly ModelRect[]): ModelRect {
  const x = Math.min(...rects.map((rect) => rect.x))
  const y = Math.min(...rects.map((rect) => rect.y))
  const right = Math.max(...rects.map((rect) => rect.x + rect.width))
  const bottom = Math.max(...rects.map((rect) => rect.y + rect.height))
  return { x, y, width: right - x, height: bottom - y }
}

function common(a: ModelRect, b: ModelRect): ModelRect {
  const x = Math.max(a.x, b.x)
  const y = Math.max(a.y, b.y)
  const right = Math.min(a.x + a.width, b.x + b.width)
  const bottom = Math.min(a.y + a.height, b.y + b.height)
  return { x, y, width: right - x, height: bottom - y }
}

function contains(rect: ModelRect, at: { readonly x: number; readonly y: number }): boolean {
  const right = rect.x + rect.width
  const bottom = rect.y + rect.height
  return at.x >= rect.x && at.x < right && at.y >= rect.y && at.y < bottom
}
