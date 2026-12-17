import {
  InterfaceName,
  WlBufferEvent,
  WlBufferRequest,
  WlCallbackEvent,
  WlDisplayEvent,
  WlPointerEvent,
  WlSurfaceRequest,
} from '../../../src/compositor/index'
import { encodeWaylandReq } from '../../wayland-helpers'
import { layer, type Page, type Screen } from './page-harness'
import { WaylandModel, type ModelRect, type ModelSurface } from './wayland-model'
import {
  above,
  ackConfigure,
  below,
  CLIENT,
  closePopup,
  commit,
  createBuffer,
  createSurface,
  destroySurface,
  getPointer,
  hideOther,
  hideWindow,
  Id,
  leave,
  makeSubsurface,
  openOther,
  openPopup,
  openWindow,
  place,
  setDesync,
  setInputRegion,
  setSync,
  surface,
  unmap,
  WIDE,
} from './worker-client'

const DISPLAY_OBJECT = 1
const FIRST_NEW_ID = 100
/** Surfaces that are subsurfaces of each other and of the windows and the popup. */
const LOOSE = [Id.Grandchild, Id.Inner, 40, 41, 42]
const SIZES = [2, 4, 6, 8, 10, 12, 14, WIDE]
const ROUNDS = 12
const CHUNKS_PER_ROUND = 5
const MAX_OPS_PER_CHUNK = 7
const PROBES = 3

interface Root {
  readonly id: number
  readonly xdgId: number
  readonly open: readonly Uint8Array[]
  readonly close: readonly Uint8Array[]
  isOpen: boolean
}

/** A linear generator, so that a seed names its run. */
function createRandom(seed: number) {
  let state = seed >>> 0
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 2 ** 32
  }
  const below = (limit: number) => Math.floor(next() * limit)
  return {
    below,
    chance: (probability: number) => next() < probability,
    pick: <T>(from: readonly T[]): T => from[below(from.length)]!,
  }
}

/**
 * Sends a random but valid client through the real worker and host, holds pixel reads and frames
 * back at random, and compares what is on the page with the model after each round.
 */
export class SubsurfaceFuzz {
  readonly #page: Page
  readonly #model = new WaylandModel()
  readonly #random: ReturnType<typeof createRandom>
  readonly #log: string[] = []
  /** The live `wl_subsurface` of each surface, also after its parent was destroyed. */
  readonly #roles = new Map<number, number>()
  readonly #buffers = new Set<number>()
  /** How many events the client had when it destroyed each surface, after which none names it. */
  readonly #destroyedAt = new Map<number, number>()
  readonly #roots: readonly Root[] = [
    { id: Id.Parent, xdgId: Id.ParentXdg, open: openWindow, close: hideWindow, isOpen: true },
    { id: Id.Other, xdgId: Id.OtherXdg, open: openOther, close: hideOther, isOpen: false },
    { id: Id.Child, xdgId: Id.ChildXdg, open: openPopup, close: closePopup, isOpen: false },
  ]
  #missing: number[] = [40, 41, 42]
  #nextId = FIRST_NEW_ID
  #chunk: Uint8Array[] = []
  #pointerRoot: number | null = null

  constructor(page: Page, seed: number) {
    this.#page = page
    this.#random = createRandom(seed)
    for (const id of [Id.Parent, Id.Other, Id.Child, Id.Grandchild, Id.Inner]) {
      this.#model.create(id)
    }
  }

  async run(): Promise<void> {
    await this.#page.send([getPointer])
    for (let round = 0; round < ROUNDS; round++) await this.#round()
    await this.#destroyAll()
  }

  async #round(): Promise<void> {
    try {
      for (let chunk = 0; chunk < CHUNKS_PER_ROUND; chunk++) await this.#sendChunk()
      await this.#checkRound()
    } catch (error) {
      throw new Error(`${this.#log.join('\n')}\n${String(error)}`)
    }
  }

  async #sendChunk(): Promise<void> {
    for (const id of this.#missing.splice(0)) {
      this.#do(`create ${id}`, createSurface(id))
      this.#model.create(id)
    }
    const ops = 1 + this.#random.below(MAX_OPS_PER_CHUNK)
    for (let op = 0; op < ops; op++) this.#clientStep()
    await this.#flush()
    if (this.#random.chance(0.3)) await this.#toggleRoot(this.#random.pick(this.#roots))
    this.#pageStep()
  }

  async #flush(): Promise<void> {
    await this.#page.send(this.#chunk.splice(0))
    this.#log.push('--')
    const failed = this.#events().find(
      (e) => e.objectId === DISPLAY_OBJECT && e.opcode === WlDisplayEvent.Error,
    )
    if (failed) throw new Error(`protocol error on object ${failed.args[0]}`)
  }

  #events() {
    return this.#page.gate.events(CLIENT)
  }

  #do(what: string, ...requests: readonly (Uint8Array | readonly Uint8Array[])[]): void {
    this.#log.push(what)
    this.#chunk.push(...(requests.flat() as Uint8Array[]))
  }

  #newId(): number {
    return this.#nextId++
  }

  /** One request, or a few that belong together. */
  #clientStep(): void {
    const { pick, below: roll } = this.#random
    const target = this.#model.get(pick(this.#alive()))
    if (!LOOSE.includes(target.id) || roll(10) < 5) {
      this.#commit(target)
      return
    }
    if (!target.role) {
      this.#join(target)
      return
    }
    const steps = [
      () => this.#leave(target),
      () => this.#destroy(target),
      () => this.#move(target),
      () => this.#move(target),
      () => this.#restack(target),
      () => this.#restack(target),
      () => this.#setMode(target, true),
      () => this.#setMode(target, false),
      () => this.#setMode(target, false),
    ]
    pick(steps)()
  }

  #alive(): number[] {
    return Array.from(this.#model.surfaces.keys())
  }

  #commit({ id }: ModelSurface): void {
    const { chance } = this.#random
    const root = this.#roots.find((candidate) => candidate.id === id)
    const buffer = this.#pickBuffer(root)
    const input = chance(0.2) ? this.#randomRect() : undefined
    const callback = chance(0.3) ? this.#newId() : undefined
    const what = { buffer, input, callback }
    this.#do(
      `commit ${id} ${JSON.stringify(what)}`,
      this.#attach(id, buffer),
      input ? setInputRegion(id, [input.x, input.y, input.width, input.height]) : [],
      callback ? surface(id, WlSurfaceRequest.Frame, [callback]) : [],
      commit(id),
    )
    this.#model.commit(id, what)
  }

  /** Windows and popups take no buffer before they are open, and are closed some other way. */
  #pickBuffer(root: Root | undefined): number | null | undefined {
    const { chance, pick } = this.#random
    if (root && !root.isOpen) return undefined
    if (chance(0.35)) return undefined
    if (!root && chance(0.15)) return null
    return pick(SIZES)
  }

  #attach(id: number, size: number | null | undefined): readonly Uint8Array[] {
    if (size === undefined) return []
    if (size === null) return [surface(id, WlSurfaceRequest.Attach, [0, 0, 0])]
    const buffer = this.#newId()
    this.#buffers.add(buffer)
    return [
      createBuffer(buffer, size),
      surface(id, WlSurfaceRequest.Attach, [buffer, 0, 0]),
      surface(id, WlSurfaceRequest.DamageBuffer, [0, 0, size, size]),
    ]
  }

  #randomRect(): ModelRect {
    const { below: roll } = this.#random
    return { x: roll(6), y: roll(6), width: 1 + roll(10), height: 1 + roll(10) }
  }

  #join(child: ModelSurface): void {
    const parents = Array.from(this.#model.surfaces.values()).filter(
      (parent) => !this.#model.isBelow(parent, child),
    )
    const parent = this.#random.pick(parents)
    const old = this.#roles.get(child.id)
    const role = this.#newId()
    this.#do(
      `${child.id} joins ${parent.id}`,
      old === undefined ? [] : leave(old),
      makeSubsurface(role, child.id, parent.id),
    )
    this.#roles.set(child.id, role)
    this.#model.addSubsurface(child.id, parent.id)
  }

  #leave({ id }: ModelSurface): void {
    this.#do(`${id} leaves`, leave(this.#roles.get(id)!))
    this.#roles.delete(id)
    this.#model.removeSubsurface(id)
  }

  /** The `wl_subsurface` may go before its surface, after it, or not at all. */
  #destroy({ id }: ModelSurface): void {
    const role = this.#roles.get(id)
    const roleFirst = this.#random.chance(0.4)
    const roleLast = this.#random.chance(0.5)
    const leaves = role === undefined ? [] : [leave(role)]
    this.#do(
      `destroy ${id}`,
      roleFirst ? leaves : [],
      destroySurface(id),
      !roleFirst && roleLast ? leaves : [],
    )
    this.#roles.delete(id)
    this.#model.destroy(id)
    this.#missing.push(id)
    this.#destroyedAt.set(id, this.#events().length)
  }

  #move({ id }: ModelSurface): void {
    const x = this.#random.below(24) - 6
    const y = this.#random.below(24) - 6
    this.#do(`${id} to ${x},${y}`, place(this.#roles.get(id)!, x, y))
    this.#model.move(id, x, y)
  }

  #restack({ id, role }: ModelSurface): void {
    const { parent } = role!
    const siblings = this.#model.childrenOf(parent).filter((sibling) => sibling.id !== id)
    const sibling = this.#random.pick<ModelSurface | null>([null, ...siblings])
    const isAbove = this.#random.chance(0.5)
    const beside = sibling?.id ?? parent.id
    const request = isAbove ? above : below
    this.#do(
      `${id} ${isAbove ? 'above' : 'below'} ${beside}`,
      request(this.#roles.get(id)!, beside),
    )
    this.#model.restack(id, sibling?.id ?? null, isAbove)
  }

  #setMode({ id }: ModelSurface, synchronized: boolean): void {
    const role = this.#roles.get(id)!
    this.#do(
      `${id} ${synchronized ? 'sync' : 'desync'}`,
      (synchronized ? setSync : setDesync)(role),
    )
    this.#model.setSynchronized(id, synchronized)
  }

  /** Hides a window or popup, or opens it up to its first frame. A window takes its popup along. */
  async #toggleRoot(root: Root): Promise<void> {
    const [window, , popup] = this.#roots
    if (root.isOpen) {
      if (root === window && popup!.isOpen) this.#close(popup!)
      if (root === popup || this.#random.chance(0.5)) this.#close(root)
      else await this.#remap(root)
      await this.#flush()
      return
    }
    if (root === popup && this.#model.get(window!.id).buffer === null) return
    this.#do(`open ${root.id}`, root.open)
    this.#model.commit(root.id, {})
    await this.#configure(root)
  }

  #close(root: Root): void {
    this.#do(`close ${root.id}`, root.close)
    this.#model.commit(root.id, { buffer: null })
    root.isOpen = false
  }

  /** Unmaps the window and starts it again on the same role objects. */
  async #remap(root: Root): Promise<void> {
    if (this.#model.get(root.id).buffer === null) return
    this.#do(`remap ${root.id}`, unmap(root.id), commit(root.id))
    this.#model.commit(root.id, { buffer: null })
    this.#model.commit(root.id, {})
    await this.#configure(root)
  }

  async #configure(root: Root): Promise<void> {
    await this.#flush()
    await ackConfigure(this.#page.gate, root.xdgId)
    root.isOpen = true
  }

  /** Holds work back, or lets some of it go on. */
  #pageStep(): void {
    const { gate, host } = this.#page
    const size = this.#random.pick(SIZES)
    const steps: readonly (readonly [string, () => void])[] = [
      [`hold reads of ${size}`, () => gate.hold(size)],
      ['release reads', () => gate.release()],
      ['hold frames', () => (host.display.hold = true)],
      ['latch frames', () => host.display.latch()],
      ['show frames', () => host.display.settle()],
      ['animation frame', () => this.#page.step()],
      ['nothing', () => {}],
    ]
    const [what, step] = this.#random.pick(steps)
    this.#log.push(`(${what})`)
    step()
  }

  async #checkRound(): Promise<void> {
    const { gate, host } = this.#page
    this.#log.push('(check)')
    gate.release()
    host.display.hold = false
    host.display.settle()
    await this.#page.shows(this.#expectedScreen())
    await this.#checkCallbacks()
    for (let probe = 0; probe < PROBES; probe++) await this.#checkInput()
    await this.#dropReleasedBuffers()
  }

  #mapped(): Root[] {
    return this.#roots.filter((root) => root.isOpen && this.#model.get(root.id).buffer !== null)
  }

  #expectedScreen(): Screen {
    return Object.fromEntries(
      this.#mapped().map(({ id }) => [
        id,
        this.#model.shown(id).map((shown) => layer(shown.surface.id, shown.size, shown.x, shown.y)),
      ]),
    )
  }

  /** Commits that apply get their frame callback, and those that wait do not. */
  async #checkCallbacks(): Promise<void> {
    const { due } = this.#model
    const expected = Array.from(due).filter(([, { alive }]) => alive)
    const answered = () =>
      new Set(
        this.#events().flatMap((e) => (e.opcode === WlCallbackEvent.Done ? [e.objectId] : [])),
      )
    const late = () => {
      const done = answered()
      return expected.filter(([callback]) => !done.has(callback))
    }
    await this.#page.until(
      () => late().length === 0,
      () => `the frame callbacks ${late().map(([callback]) => callback)}`,
    )
    const done = answered()
    for (const { id, waiting } of this.#model.surfaces.values()) {
      const early = waiting.find(({ change }) => change.callback && done.has(change.callback))
      if (early) throw new Error(`callback ${early.change.callback} of ${id} came too early`)
    }
    due.clear()
  }

  async #checkInput(): Promise<void> {
    const roots = this.#mapped()
    if (roots.length === 0) return
    const root = this.#random.pick(roots).id
    const x = this.#random.below(30) - 6
    const y = this.#random.below(30) - 6
    if (this.#pointerRoot !== null && this.#pointerRoot !== root) this.#leavePointerRoot()
    this.#pointerRoot = root
    this.#page.pointer('pointermove', root, x, y)
    this.#page.step()
    await this.#page.send()
    const expected = this.#model.inputAt(root, x, y)
    const focus = this.#pointerFocus()
    if (focus === expected) return
    throw new Error(`the pointer at ${x},${y} of ${root} is in ${focus}, not ${expected}`)
  }

  #leavePointerRoot(): void {
    if (!this.#page.hasRoot(this.#pointerRoot!)) return
    this.#page.pointer('pointerleave', this.#pointerRoot!, 0, 0)
  }

  #pointerFocus(): number | null {
    const events = this.#events()
    const at = events.findLastIndex(
      ({ objectId, opcode }) =>
        objectId === Id.Pointer &&
        (opcode === WlPointerEvent.Enter || opcode === WlPointerEvent.Leave),
    )
    const last = events[at]
    if (last?.opcode !== WlPointerEvent.Enter) return null
    const id = last.args[1]!
    return at < (this.#destroyedAt.get(id) ?? 0) ? null : id
  }

  /** No buffer is released twice. A client destroys one after its release. */
  async #dropReleasedBuffers(): Promise<void> {
    for (const buffer of this.#buffers) {
      const count = this.#releases(buffer)
      if (count > 1) throw new Error(`buffer ${buffer} was released ${count} times`)
      if (count === 0) continue
      this.#buffers.delete(buffer)
      const request = WlBufferRequest.Destroy
      this.#chunk.push(encodeWaylandReq(buffer, InterfaceName.WlBuffer, request))
    }
    await this.#flush()
  }

  #releases(buffer: number): number {
    return this.#events().filter(
      ({ objectId, opcode }) => objectId === buffer && opcode === WlBufferEvent.Release,
    ).length
  }

  /** In the end the page keeps nothing, and the client has every buffer back. */
  async #destroyAll(): Promise<void> {
    for (const root of this.#roots.toReversed()) if (root.isOpen) this.#close(root)
    for (const id of this.#alive()) this.#do(`destroy ${id}`, destroySurface(id))
    await this.#flush()
    const { host } = this.#page
    const kept = () => Array.from(this.#buffers).filter((buffer) => this.#releases(buffer) !== 1)
    await this.#page.until(
      () => host.host.surfaceCount === 0 && kept().length === 0,
      () =>
        `${this.#log.join('\n')}\n${host.host.surfaceCount} canvases and buffers ${kept()} to go`,
    )
  }
}
