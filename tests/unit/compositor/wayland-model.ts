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
  /** Names the frame of a WebGPU buffer, which may get lost on its way to the screen. */
  readonly ticket?: number
  readonly scale?: number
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
  /** A frame got lost while this waited, so the client may be told to draw again at once. */
  mayAnswerEarly: boolean
  applied: boolean
}

/** What a commit left its surface with. */
interface Picture {
  readonly buffer: number
  /** The buffer's size, divided by its scale. */
  readonly size: number
  readonly geometry: ModelRect | null
}

/** What the page has on the canvas of a surface. */
interface OnPage {
  readonly buffer: number | undefined
  readonly size: number | undefined
  readonly geometry: ModelRect | null
}

/**
 * What a surface got in one go. The commits of a synchronized subsurface add up until its parent
 * commits, so if the last frame in them is lost, then that goes for all they say of the picture.
 */
interface Update {
  /** Tells the updates of a surface apart. */
  readonly name: string
  /** The last commit in it that brought or took away a frame. */
  frame: ModelChange | undefined
  picture: Picture | null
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
  /** What the client drew last, also if it got lost on its way to the screen. */
  buffer: number | null
  scale: number
  input: ModelRect | null
  /** What the client set as the window, cut to what its surfaces covered at that moment. */
  geometry: ModelRect | null
  updates: Update[]
}

export interface Shown {
  readonly surface: ModelSurface
  /** The size of the buffer, which names it. */
  readonly buffer: number
  readonly size: number
  readonly x: number
  readonly y: number
}

/** Names the update that stands for all before it. */
const SETTLED = 'settled'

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

function changesFrame({ buffer, ticket }: ModelChange): boolean {
  return buffer !== undefined || ticket !== undefined
}

function pictureOf({ buffer, scale, geometry }: ModelSurface): Picture | null {
  return buffer === null ? null : { buffer, size: buffer / scale, geometry }
}

export class WaylandModel {
  readonly surfaces = new Map<number, ModelSurface>()
  /** The frame callbacks of commits that were applied. */
  readonly due = new Map<number, ModelSurface>()
  readonly #isOnScreen: (ticket: number) => boolean
  readonly #onPage: (id: number) => OnPage
  #steps = 0

  /**
   * `isOnScreen` tells which WebGPU frames got there, and `onPage` what the page shows, where the
   * rules leave that open.
   */
  constructor(isOnScreen: (ticket: number) => boolean, onPage: (id: number) => OnPage) {
    this.#isOnScreen = isOnScreen
    this.#onPage = onPage
  }

  create(id: number): void {
    this.surfaces.set(id, {
      id,
      alive: true,
      role: null,
      waiting: [],
      asked: [null],
      stack: [null],
      buffer: null,
      scale: 1,
      input: null,
      geometry: null,
      updates: [],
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
    surface.waiting.push({
      surface,
      change,
      stack: surface.asked,
      brings,
      mayAnswerEarly: false,
      applied: false,
    })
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
    const holders = this.#holders()
    const isOther = (entry: Placed | null) => entry?.role !== role
    role.parent.asked = role.parent.asked.filter(isOther)
    role.parent.stack = role.parent.stack.filter(isOther)
    surface.role = null
    this.#applyWhatNothingHolds(holders)
  }

  destroy(id: number): void {
    const surface = this.get(id)
    for (const child of this.childrenOf(surface)) this.removeSubsurface(child.id)
    surface.waiting = []
    this.removeSubsurface(id)
    surface.alive = false
    this.surfaces.delete(id)
  }

  /** The WebGPU of the surface ended, and with it the frames that still wait to be shown. */
  discardFrames(id: number): void {
    const holders = this.#holders()
    const updates = Map.groupBy(this.get(id).waiting, (commit) => holders.get(commit))
    for (const commits of updates.values()) {
      const frame = commits.findLast(({ change }) => changesFrame(change))
      if (frame?.change.ticket === undefined) continue
      for (const commit of commits) commit.mayAnswerEarly = true
    }
  }

  /** Names the last frame that the surface got, if that is a WebGPU one. */
  lastTicket({ updates }: ModelSurface): number | undefined {
    return updates.findLast(({ frame }) => frame !== undefined)?.frame?.ticket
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
  shown(id: number): Shown[] {
    return this.#layers(this.get(id), (surface) => this.#onScreen(surface))
  }

  #layers(
    surface: ModelSurface,
    look: (surface: ModelSurface) => Picture | null,
    x = 0,
    y = 0,
  ): Shown[] {
    const picture = look(surface)
    if (picture === null) return []
    const { buffer, size } = picture
    return surface.stack.flatMap((entry) => {
      if (entry === null) return [{ surface, buffer, size, x, y }]
      const { role } = entry
      return isCurrent(role) ? this.#layers(role.surface, look, x + entry.x, y + entry.y) : []
    })
  }

  /**
   * The last picture that got on screen, as the client last described it. A commit without a
   * buffer describes the last one that the client drew, so it says nothing of an older one.
   */
  #onScreen(surface: ModelSurface): Picture | null {
    const pictures = this.#possiblePictures(surface)
    if (pictures.length === 1) return pictures[0]!
    const picture = this.#pictureOnPage(surface, pictures)
    // `null` is an answer too: the page may never have got a frame of this surface.
    return picture === undefined ? pictures.at(-1)! : picture
  }

  /**
   * The compositor may skip a commit when there is a newer one. So once the newest frame is lost,
   * the page may have stayed with any picture since the last frame that surely got on screen.
   */
  #possiblePictures({ updates }: ModelSurface): readonly (Picture | null)[] {
    let pictures: (Picture | null)[] = [null]
    let isLost = false
    for (const { frame, picture } of updates) {
      const ticket = frame?.ticket
      const isShown = ticket !== undefined && this.#isOnScreen(ticket)
      if (frame) isLost = ticket !== undefined && !isShown
      if (isShown) pictures = []
      if (!isLost) pictures.push(picture)
    }
    return isLost ? pictures : pictures.slice(-1)
  }

  #pictureOnPage(
    { id }: ModelSurface,
    pictures: readonly (Picture | null)[],
  ): Picture | null | undefined {
    const { buffer, size, geometry } = this.#onPage(id)
    if (buffer === undefined) return pictures.includes(null) ? null : undefined
    const alike = pictures.filter((picture) => picture?.buffer === buffer && picture.size === size)
    const isWindow = (picture: Picture | null) =>
      JSON.stringify(picture?.geometry) === JSON.stringify(geometry)
    return alike.findLast(isWindow) ?? alike.findLast((picture) => !picture?.geometry)
  }

  /** The page has shown all that it is going to, so what it shows now is what counts from here. */
  settle(): void {
    for (const surface of this.surfaces.values()) {
      // The page gets no frames of a surface without a role, and may still have an older one.
      const picture = this.#pictureOnPage(surface, this.#possiblePictures(surface))
      if (picture === undefined) continue
      const last = surface.updates.findLast(({ frame }) => frame !== undefined)
      const settled = { name: SETTLED, frame: undefined, picture }
      const ticket = last?.frame?.ticket
      const isLost = ticket !== undefined && !this.#isOnScreen(ticket)
      surface.updates = isLost ? [settled, last!] : [{ ...settled, frame: last?.frame }]
    }
  }

  /** The window is what the client set, or else the smallest box around all that shows in it. */
  window(id: number): ModelRect {
    return this.#onScreen(this.get(id))?.geometry ?? coveredBy(this.shown(id))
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
      const inside = square(shown.size)
      const at = { x: x - shown.x, y: y - shown.y }
      const region = shown.surface.input
      return contains(inside, at) && (region === null || contains(region, at))
    })
    return hit ?? null
  }

  /** The surface at the top of those whose commits took each waiting commit along, or its own. */
  #holders(): Map<Commit, ModelSurface> {
    const all = Array.from(this.surfaces.values()).flatMap(({ waiting }) => waiting)
    const holderOf = (commit: Commit): ModelSurface => {
      const taker = isTaken(commit) && all.find((other) => other.brings.includes(commit))
      return taker ? holderOf(taker) : commit.surface
    }
    return new Map(all.map((commit) => [commit, holderOf(commit)]))
  }

  #applyWhatNothingHolds(holders = this.#holders()): void {
    this.#steps++
    for (const surface of this.surfaces.values()) {
      if (isSynchronized(surface)) continue
      for (const commit of surface.waiting.slice()) this.#apply(commit, holders)
    }
  }

  #apply(commit: Commit, holders: ReadonlyMap<Commit, ModelSurface>): void {
    if (commit.applied) return
    commit.applied = true
    const { surface, change } = commit
    surface.waiting = surface.waiting.filter((other) => other !== commit)
    if (change.buffer !== undefined) surface.buffer = change.buffer
    if (change.scale !== undefined) surface.scale = change.scale
    if (change.input !== undefined) surface.input = change.input
    if (change.callback !== undefined) this.due.set(change.callback, surface)
    surface.stack = commit.stack
    for (const brought of commit.brings) this.#apply(brought, holders)
    if (change.buffer === null) surface.geometry = null
    // The client sets it for what it has drawn, whether or not that gets on screen.
    const drawn = () => coveredBy(this.#layers(surface, pictureOf))
    if (change.geometry) surface.geometry = common(change.geometry, drawn())
    const update = this.#updateOf(surface, `${this.#steps}:${holders.get(commit)?.id}`)
    if (changesFrame(change)) update.frame = change
    update.picture = pictureOf(surface)
  }

  #updateOf({ updates }: ModelSurface, name: string): Update {
    const last = updates.at(-1)
    if (last?.name === name) return last
    const update: Update = { name, frame: undefined, picture: null }
    updates.push(update)
    return update
  }
}

function square(size: number): ModelRect {
  return { x: 0, y: 0, width: size, height: size }
}

function coveredBy(layers: readonly Shown[]): ModelRect {
  return boxAround(layers.map(({ x, y, size }) => ({ ...square(size), x, y })))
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
