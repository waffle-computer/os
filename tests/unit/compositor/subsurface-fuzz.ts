import { expect } from 'bun:test'
import {
  WlCallbackEvent,
  WlDisplayEvent,
  WlSurfaceRequest,
  WorkerOutType,
  XdgSurfaceEvent,
  type WorkerOutMessage,
} from '../../../src/compositor/index'
import { FuzzBuffers } from './fuzz-buffers'
import { FuzzGpu } from './fuzz-gpu'
import { InputFuzz } from './input-fuzz'
import { layer, type Page, type Screen } from './page-harness'
import { createRandom, type Random } from './seeded-random'
import { boxAround, WaylandModel, type ModelRect, type ModelSurface } from './wayland-model'
import {
  above,
  ackSerial,
  below,
  CLIENT,
  closePopup,
  commit,
  createSurface,
  destroySurface,
  getPointer,
  getTouch,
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
  setGeometry,
  setInputRegion,
  setScale,
  setSync,
  surface,
  unmap,
  WIDE,
} from './worker-client'

const DISPLAY_OBJECT = 1
/** How far a window or popup is. Its client may draw it once it has heard a configure. */
const RootStage = { Closed: 'closed', Opening: 'opening', Open: 'open' } as const
type RootStageValue = (typeof RootStage)[keyof typeof RootStage]
const FIRST_NEW_ID = 100
/** Surfaces that are subsurfaces of each other and of the windows and the popup. */
const LOOSE = [Id.Grandchild, Id.Inner, 40, 41, 42]
const SIZES = [2, 4, 6, 8, 10, 12, 14, WIDE]
const SCALES = [1, 2]
/** How many of its surfaces a client draws with WebGPU. */
const GPU_SHARES = [0, 0.4, 0.4, 1]
const ROUNDS = 12
const CHUNKS_PER_ROUND = 5
const MAX_OPS_PER_CHUNK = 7
const PROBES = 5
/** More frames than the compositor keeps replaced buffers of. */
const BURST_COMMITS = 12

interface Root {
  readonly id: number
  readonly xdgId: number
  readonly open: readonly Uint8Array[]
  readonly close: readonly Uint8Array[]
  /** Its client sets a window geometry at times. */
  readonly setsGeometry: boolean
  stage: RootStageValue
  /** The last configure that its client had heard when it began to open it. */
  serialBefore: number | undefined
}

const nameOf = (surfaceId: number, incarnation: number) => `${surfaceId}:${incarnation}`

/** Every surface that the commits in a message draw or list. */
function namedSurfaces(message: WorkerOutMessage): readonly string[] {
  const commits = message.type === WorkerOutType.SurfaceTreeCommit ? message.updates : []
  const all = message.type === WorkerOutType.SurfaceCommit ? [message.payload] : commits
  return all.flatMap((commit) => {
    const own = nameOf(commit.surfaceId, commit.surfaceIncarnation)
    const children = commit.subsurfacesBelow.concat(commit.subsurfacesAbove)
    return children.map((child) => nameOf(child.surfaceId, child.incarnation)).concat(own)
  })
}

/**
 * Sends a random but valid client through the real worker and host, holds pixel reads and frames
 * back at random, and compares what is on the page with the model after each round.
 */
export class SubsurfaceFuzz {
  readonly #page: Page
  readonly #model: WaylandModel
  readonly #gpu: FuzzGpu
  readonly #gpuShare: number
  readonly #random: Random
  readonly #input: InputFuzz
  readonly #log: string[] = []
  /** The live `wl_subsurface` of each surface, also after its parent was destroyed. */
  readonly #roles = new Map<number, number>()
  readonly #buffers: FuzzBuffers
  /** Every frame callback it asked for. */
  readonly #callbacks = new Set<number>()
  /** The surfaces that the worker said are gone, in the messages up to this one. */
  readonly #retired = new Set<string>()
  #seenMessages = 0
  readonly #roots: readonly Root[]
  #missing: number[] = [40, 41, 42]
  #nextId = FIRST_NEW_ID
  #chunk: Uint8Array[] = []

  constructor(page: Page, seed: number) {
    this.#page = page
    this.#random = createRandom(seed)
    this.#model = new WaylandModel(
      (ticket) => page.gpu.shown.has(ticket),
      (id) => page.pictureOf(id),
    )
    this.#gpu = new FuzzGpu(page, this.#model, () => this.#newId())
    this.#buffers = new FuzzBuffers(page, this.#gpu, this.#random, () => this.#newId())
    this.#gpuShare = this.#random.pick(GPU_SHARES)
    page.answersLate = this.#random.chance(0.5)
    this.#input = new InputFuzz(page, this.#model, this.#random)
    const setsGeometry = () => this.#random.chance(0.5)
    this.#roots = [
      {
        id: Id.Parent,
        xdgId: Id.ParentXdg,
        open: openWindow,
        close: hideWindow,
        setsGeometry: setsGeometry(),
        stage: RootStage.Open,
        serialBefore: undefined,
      },
      {
        id: Id.Other,
        xdgId: Id.OtherXdg,
        open: openOther,
        close: hideOther,
        setsGeometry: setsGeometry(),
        stage: RootStage.Closed,
        serialBefore: undefined,
      },
      {
        id: Id.Child,
        xdgId: Id.ChildXdg,
        open: openPopup,
        close: closePopup,
        setsGeometry: setsGeometry(),
        stage: RootStage.Closed,
        serialBefore: undefined,
      },
    ]
    for (const id of [Id.Parent, Id.Other, Id.Child, Id.Grandchild, Id.Inner]) this.#create(id)
  }

  #create(id: number): void {
    this.#model.create(id)
    this.#gpu.setUse(id, this.#random.chance(this.#gpuShare))
  }

  async run(): Promise<void> {
    await this.#page.send([getPointer, getTouch])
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
      this.#create(id)
    }
    this.#gpu.listen()
    const ops = 1 + this.#random.below(MAX_OPS_PER_CHUNK)
    for (let op = 0; op < ops; op++) this.#clientStep()
    await this.#flush()
    if (this.#random.chance(0.3)) await this.#toggleRoot(this.#random.pick(this.#roots))
    await this.#pageStep()
  }

  async #flush(): Promise<void> {
    await this.#page.send(this.#chunk.splice(0))
    this.#log.push('--')
    const failed = this.#events().find(
      (e) => e.objectId === DISPLAY_OBJECT && e.opcode === WlDisplayEvent.Error,
    )
    if (failed) throw new Error(`protocol error on object ${failed.args[0]}`)
    this.#gpu.listen()
    for (const root of this.#roots) this.#finishOpening(root)
  }

  #lastSerial({ xdgId }: Root): number | undefined {
    const isConfigure = (e: { readonly objectId: number; readonly opcode: number }) =>
      e.objectId === xdgId && e.opcode === XdgSurfaceEvent.Configure
    return this.#events().findLast(isConfigure)?.args[0]
  }

  #beginOpening(root: Root): void {
    root.stage = RootStage.Opening
    root.serialBefore = this.#lastSerial(root)
  }

  /** A popup hears where it goes once its window is on the page. Its client goes on meanwhile. */
  #finishOpening(root: Root): void {
    if (root.stage !== RootStage.Opening) return
    const serial = this.#lastSerial(root)
    if (serial === undefined || serial === root.serialBefore) return
    this.#do(`ack ${root.id}`, ackSerial(root.xdgId, serial))
    root.stage = RootStage.Open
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
    if (this.#gpu.canDraw(target.id) && roll(15) === 0) {
      this.#do(`unbind ${target.id}`, this.#gpu.unbind(target.id))
      return
    }
    if (roll(40) === 0) {
      for (let count = 0; count < BURST_COMMITS; count++) this.#commit(target)
      return
    }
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
    if (chance(0.05)) this.#switchKind(id)
    const root = this.#roots.find((candidate) => candidate.id === id)
    const { size: buffer, requests, ticket } = this.#buffers.attach(id, this.#pickBuffer(id, root))
    const scale = chance(0.15) ? this.#random.pick(SCALES) : undefined
    const input = chance(0.2) ? this.#randomRect() : undefined
    const callback = chance(0.3) ? this.#newId() : undefined
    if (callback) this.#callbacks.add(callback)
    const geometry = root && this.#pickGeometry(root, buffer, scale)
    const what = { buffer, ticket, scale, input, geometry, callback }
    this.#do(
      `commit ${id} ${JSON.stringify(what)}`,
      requests,
      scale ? setScale(id, scale) : [],
      input ? setInputRegion(id, [input.x, input.y, input.width, input.height]) : [],
      root && geometry ? setGeometry(root.xdgId, geometry) : [],
      callback ? surface(id, WlSurfaceRequest.Frame, [callback]) : [],
      commit(id),
    )
    this.#model.commit(id, what)
  }

  /** The client goes on to draw the surface with the other kind of buffers. */
  #switchKind(id: number): void {
    const isGpu = !this.#gpu.isUsedBy(id)
    this.#do(`${id} uses ${isGpu ? 'WebGPU' : 'SHM'}`, this.#gpu.unbind(id))
    this.#gpu.setUse(id, isGpu)
  }

  /** A client may only set one with a buffer, and where its surface is. */
  #pickGeometry(
    { id, setsGeometry }: Root,
    buffer: number | null | undefined,
    scale: number | undefined,
  ): ModelRect | undefined {
    const { below: roll, chance } = this.#random
    const before = this.#model.get(id)
    const drawn = buffer ?? before.buffer
    if (!setsGeometry || drawn === null || chance(0.6)) return undefined
    const size = drawn / (scale ?? before.scale)
    const x = roll(size + 6) - 6
    const y = roll(size + 6) - 6
    return { x, y, width: Math.max(1, 1 - x) + roll(16), height: Math.max(1, 1 - y) + roll(16) }
  }

  /** Windows and popups take no buffer before they are open, and are closed some other way. */
  #pickBuffer(id: number, root: Root | undefined): number | null | undefined {
    const { chance, pick } = this.#random
    if (root && root.stage !== RootStage.Open) return undefined
    if (chance(0.35)) return undefined
    if (!root && chance(0.15)) return null
    if (!this.#gpu.isUsedBy(id)) return pick(SIZES)
    if (!this.#gpu.hasBinding(id)) this.#bind(id)
    return this.#gpu.canDraw(id) ? pick(SIZES) : undefined
  }

  /** The worker answers in the surface's turn, so nothing may hold that up. */
  #bind(id: number): void {
    this.#page.gate.release()
    this.#do(`bind ${id}`, this.#gpu.bind(id))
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
      this.#gpu.unbind(id),
      this.#buffers.dropOf(id),
    )
    this.#roles.delete(id)
    this.#model.destroy(id)
    this.#missing.push(id)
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
    if (root.stage !== RootStage.Closed) {
      if (root === window) this.#close(popup!)
      if (root === popup || this.#random.chance(0.5)) this.#close(root)
      else this.#remap(root)
      await this.#flush()
      return
    }
    if (root === popup && this.#model.shown(window!.id).length === 0) return
    this.#do(`open ${root.id}`, root.open)
    this.#model.commit(root.id, {})
    this.#beginOpening(root)
    await this.#flush()
  }

  #close(root: Root): void {
    if (root.stage === RootStage.Closed) return
    this.#input.rootCloses(root.id)
    this.#do(`close ${root.id}`, this.#gpu.unbind(root.id), root.close)
    this.#model.commit(root.id, { buffer: null })
    root.stage = RootStage.Closed
  }

  /** Unmaps the window and starts it again on the same role objects. */
  #remap(root: Root): void {
    if (this.#model.get(root.id).buffer === null) return
    this.#input.rootCloses(root.id)
    this.#do(`remap ${root.id}`, this.#gpu.unbind(root.id), unmap(root.id), commit(root.id))
    this.#model.commit(root.id, { buffer: null })
    this.#model.commit(root.id, {})
    this.#beginOpening(root)
  }

  /** Holds work back, or lets some of it go on. */
  async #pageStep(): Promise<void> {
    const { gate, gpu, host } = this.#page
    const size = this.#random.pick(SIZES)
    const steps: readonly (readonly [string, () => void])[] = [
      [`hold reads of ${size}`, () => gate.hold(size)],
      ['release reads', () => gate.release()],
      ['hold frames', () => (host.display.hold = true)],
      ['latch frames', () => host.display.latch()],
      ['show frames', () => host.display.settle()],
      ['hold WebGPU frames', () => (gpu.hold = true)],
      ['show WebGPU frames', () => gpu.show()],
      ['show WebGPU frames, and tell nobody', () => gpu.publish()],
      ['lose WebGPU frames', () => gpu.drop()],
      ['animation frame', () => this.#page.step()],
      ['nothing', () => {}],
    ]
    const [what, step] = this.#random.pick(steps)
    this.#log.push(`(${what})`)
    const { inFlight, shown } = gpu
    const shownBefore = shown.size
    step()
    // The page has yet to hear of WebGPU frames that this step or the one before put on screen.
    if (inFlight === 0 && shown.size === shownBefore) this.#checkFit()
    await new Promise((resolve) => setTimeout(resolve, 0))
    this.#checkFit()
  }

  /**
   * At every moment, a canvas has the size of the frame in it, and a window without a geometry of
   * its own is what its canvases cover. So none is ever ahead of its pixels. WebGPU frames are on
   * screen a moment before the page hears of it.
   */
  #checkFit(): void {
    for (const { id, setsGeometry } of this.#roots) {
      const boxes = this.#page.boxes(id)
      if (boxes.length === 0) continue
      const covered = boxAround(boxes.map((b) => b.box))
      if (!setsGeometry) expect(this.#page.window(id)).toEqual(covered)
      if (this.#page.host.display.inFlight + this.#page.gpu.inFlight > 0) continue
      for (const { box, frameWidth } of boxes) expect(SCALES).toContain(frameWidth! / box.width)
    }
  }

  async #checkRound(): Promise<void> {
    const { gpu } = this.#page
    this.#log.push('(check)')
    this.#page.letGo()
    gpu.hold = false
    gpu.show()
    await this.#gpuSettles()
    await this.#page.shows(() => this.#expectedScreen())
    this.#checkFit()
    await this.#checkSizes()
    await this.#checkWindows()
    await this.#checkOrder()
    this.#checkRetired()
    expect(this.#page.early).toEqual([])
    await this.#checkCallbacks()
    this.#model.settle()
    const roots = this.#mapped().map(({ id }) => id)
    for (let probe = 0; probe < PROBES; probe++) this.#log.push(await this.#input.probe(roots))
    this.#chunk.push(...this.#buffers.dropReleased())
    await this.#flush()
  }

  /** Waits until each WebGPU frame is either on screen or lost for good. */
  async #gpuSettles(): Promise<void> {
    const owed = () =>
      Array.from(this.#model.surfaces.values()).filter((surface) => this.#gpu.isOwed(surface))
    const isSettled = () => {
      this.#gpu.listen()
      return owed().length === 0
    }
    await this.#page.until(isSettled, () => `the WebGPU frames of ${owed().map(({ id }) => id)}`)
  }

  #mapped(): Root[] {
    return this.#roots.filter(
      ({ id, stage }) => stage === RootStage.Open && this.#model.shown(id).length > 0,
    )
  }

  #expectedScreen(): Screen {
    return Object.fromEntries(
      this.#mapped().map(({ id }) => [
        id,
        this.#model
          .shown(id)
          .map((shown) => layer(shown.surface.id, shown.buffer, shown.x, shown.y)),
      ]),
    )
  }

  async #checkSizes(): Promise<void> {
    await this.#matches(
      'sizes',
      (id) => this.#page.boxes(id).map(({ box }) => box.width),
      (id) => this.#model.shown(id).map(({ size }) => size),
    )
  }

  async #checkWindows(): Promise<void> {
    await this.#matches(
      'window',
      (id) => this.#page.window(id),
      (id) => this.#model.window(id),
    )
  }

  /** The page keeps no place for a surface that has gone. */
  async #checkOrder(): Promise<void> {
    const order = (id: number) => {
      const placed = this.#model.placed(id)
      const root = placed.indexOf(this.#model.get(id))
      return this.#model.shown(id).map((shown) => placed.indexOf(shown.surface) - root)
    }
    await this.#matches('order', (id) => this.#page.order(id), order)
  }

  /** Waits, as the last commit may change nothing that shows and still be on its way. */
  async #matches(
    what: string,
    onPage: (root: number) => unknown,
    inModel: (root: number) => unknown,
  ): Promise<void> {
    for (const { id } of this.#mapped()) {
      const expected = () => JSON.stringify(inModel(id))
      const actual = () => JSON.stringify(onPage(id))
      await this.#page.until(
        () => actual() === expected(),
        () => `the ${what} of ${id} to be ${expected()}, not ${actual()}`,
      )
    }
  }

  /** `SurfaceRetired` is the last message that names a surface. */
  #checkRetired(): void {
    const { emitted } = this.#page.gate
    for (const message of emitted.slice(this.#seenMessages)) {
      const late = namedSurfaces(message).find((name) => this.#retired.has(name))
      if (late) throw new Error(`surface ${late} is named after it was retired`)
      if (message.type !== WorkerOutType.SurfaceRetired) continue
      this.#retired.add(nameOf(message.surfaceId, message.surfaceIncarnation))
    }
    this.#seenMessages = emitted.length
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
    this.#checkAnsweredOnce()
    for (const { id, waiting } of this.#model.surfaces.values()) {
      const early = waiting.find(
        ({ change, mayAnswerEarly }) =>
          !mayAnswerEarly && change.callback && done.has(change.callback),
      )
      if (early) throw new Error(`callback ${early.change.callback} of ${id} came too early`)
    }
    due.clear()
  }

  /** The client uses no callback id twice, so each is answered at most once. */
  #checkAnsweredOnce(): void {
    const seen = new Set<number>()
    for (const { objectId, opcode } of this.#events()) {
      if (opcode !== WlCallbackEvent.Done || !this.#callbacks.has(objectId)) continue
      if (seen.has(objectId)) throw new Error(`callback ${objectId} was answered twice`)
      seen.add(objectId)
    }
  }

  /** In the end the page keeps nothing, and the client has every buffer back. */
  async #destroyAll(): Promise<void> {
    for (const root of this.#roots.toReversed()) this.#close(root)
    for (const id of this.#alive()) {
      this.#do(`destroy ${id}`, destroySurface(id), this.#gpu.unbind(id), this.#buffers.dropOf(id))
    }
    await this.#flush()
    const { host } = this.#page.host
    const kept = () => this.#buffers.unreleased()
    await this.#page.until(
      () => host.surfaceCount + host.gpuBindingCount + kept().length === 0,
      () =>
        `${this.#log.join('\n')}\n${host.surfaceCount} canvases, ${host.gpuBindingCount} bindings and buffers ${kept()} to go`,
    )
  }
}
