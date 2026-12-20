import {
  relocate,
  type Crossing,
  type Registration,
  type MoveRefusalValue,
  type SurfaceDestination,
} from './relocate'
import {
  stationarySession,
  type DisplayHost,
  type DisplayHostPackedRect,
  type DisplayHostShmFrame,
  type SoftwareBatch,
  type SoftwareImage,
  type SoftwareOutput,
} from '../../session/wayland'
import { WAYLAND_CANVAS_CLASS } from '../mounted-surface'
import { CommitFrame, StageStatus, type FittedRoot, type SurfaceTrees } from './surface-tree'
import {
  StationaryPhase,
  type InputTarget,
  type StationaryProbe,
  type SurfaceCommitPayload,
} from '../worker-protocol'
import { connectionPrefix, surfaceKey } from '../surface-turns'

const Step = {
  Staged: 'staged',
  Held: 'held',
  Installed: 'installed',
  Retained: 'retained',
  Unlinked: 'unlinked',
  Retired: 'retired',
  Cancelled: 'cancelled',
  Transfer: 'transfer',
  Done: 'done',
  Moved: 'moved',
  Failed: 'failed',
} as const

class TopologyCancelled extends Error {}

type StepName = (typeof Step)[keyof typeof Step]
type Trees = SurfaceTrees<HTMLElement>
type Stage = NonNullable<ReturnType<Trees['stage']>>
type Candidate = NonNullable<ReturnType<Stage['prepare']>>
type Fit = FittedRoot<HTMLElement>
type Payload = SurfaceCommitPayload
interface Ports {
  readonly crossing?: Crossing
  readonly trees: Trees
  presentation(): AbortSignal | undefined
  stop(reason: unknown): void
  display(): Promise<DisplayHost>
  frame(payload: Payload): DisplayHostShmFrame | null
  mount(key: string): HTMLElement | undefined
  register(fit: Fit): Registration | null
  applied(updates: readonly Payload[], fit: Fit): void
  coldFramePresented?(updates: readonly Payload[]): void
  cancelled?(updates: readonly Payload[]): void
  failed(updates: readonly Payload[], reason: unknown): void
}
interface Content extends InputTarget {
  image: SoftwareImage
  sequence: number
  hasBase: boolean
}
interface UploadResult {
  readonly batch: SoftwareBatch
  readonly contents: readonly Content[]
  readonly unplacedKeys: readonly string[]
}
interface UnplacedSurface {
  payload: Payload
  readonly frame: DisplayHostShmFrame
  readonly buffer: Uint8Array
}

const BYTES_PER_PIXEL = 4

export function copyPackedRect(
  src: Uint8Array,
  dst: Uint8Array,
  dstStride: number,
  rect: DisplayHostPackedRect,
): void {
  const rowBytes = rect.width * BYTES_PER_PIXEL
  for (let row = 0; row < rect.height; row++) {
    const srcStart = rect.byteOffset + row * rect.stride
    const dstStart = (rect.y + row) * dstStride + rect.x * BYTES_PER_PIXEL
    dst.set(src.subarray(srcStart, srcStart + rowBytes), dstStart)
  }
}

function mergeUnplacedFrame(
  existing: UnplacedSurface | undefined,
  payload: Payload,
  frame: DisplayHostShmFrame,
): UnplacedSurface {
  if (!frame.packedRects) {
    const stride = frame.stride ?? frame.width * BYTES_PER_PIXEL
    const buffer = new Uint8Array(frame.pixels.slice(0))
    return {
      payload,
      buffer,
      frame: {
        width: frame.width,
        height: frame.height,
        format: frame.format,
        stride,
        pixels: buffer.buffer,
      },
    }
  }
  if (
    !existing ||
    existing.frame.width !== frame.width ||
    existing.frame.height !== frame.height ||
    existing.frame.format !== frame.format
  ) {
    throw Error('Missing initial unplaced pixels')
  }
  const src = new Uint8Array(frame.pixels)
  const dstStride = existing.frame.stride ?? existing.frame.width * BYTES_PER_PIXEL
  for (const rect of frame.packedRects) copyPackedRect(src, existing.buffer, dstStride, rect)
  existing.payload = payload
  return existing
}

function cloneUnplaced(entry: UnplacedSurface): UnplacedSurface {
  const buffer = new Uint8Array(entry.buffer.slice())
  return {
    payload: entry.payload,
    buffer,
    frame: { ...entry.frame, pixels: buffer.buffer },
  }
}

function cloneFrame(frame: DisplayHostShmFrame): DisplayHostShmFrame {
  return { ...frame, pixels: frame.pixels.slice(0) }
}

function keyOf(p: InputTarget) {
  return surfaceKey(p.connectionGen, p.surfaceId, p.surfaceIncarnation)
}

function commitFrame(payload: Payload) {
  if (payload.frameMissing) return CommitFrame.Missing
  if (payload.pixels) return CommitFrame.Arrived
  return CommitFrame.None
}

function arrived(payload: Payload) {
  if (payload.gpu || payload.popupGeometry) throw Error('Unsupported stationary commit')
  return { key: keyOf(payload), payload, frame: commitFrame(payload) }
}

const MAIN = 'A'
const CHILD = 'B'
const MARKER = 10
const MAX_PROOF_EVENTS = 512

interface StationaryProofHandle {
  open(): Promise<void>
  move(side: string, refuse?: MoveRefusalValue): Promise<boolean>
  arm(): void
  release(): void
  read(): Record<string, unknown>
}

type ProofScope = typeof globalThis & {
  __stationary?: StationaryProofHandle
  __openProofDesk?: () => Promise<void>
}

export class StationaryProof {
  readonly #enabled: boolean
  readonly #events: unknown[] = []
  readonly #handle?: StationaryProofHandle
  #armed = false
  #gate?: ReturnType<typeof Promise.withResolvers<void>>
  active = 0
  draining = 0
  moving = false
  constructor(outputs: ReadonlyMap<string, Output>, trees: Trees, route?: Crossing) {
    this.#enabled = stationarySession()
    if (!this.#enabled) return
    const move = async (side: string, refuse?: MoveRefusalValue) => {
      if (!route || this.moving || (side !== MAIN && side !== CHILD)) return false
      const target = route.output(side === CHILD)
      const marker = Array.from(outputs.values()).find((o) => o.root.surfaceId === MARKER)
      if (!marker || !target || !route.eligible()) return false
      this.moving = true
      this.active++
      try {
        const ok = await marker.move(route, target, refuse)
        this.record({ op: ok ? Step.Moved : Step.Transfer, root: MARKER, output: target.id })
        return ok
      } finally {
        this.moving = false
        this.active--
      }
    }
    const handle: StationaryProofHandle = {
      open: () => (globalThis as ProofScope).__openProofDesk!(),
      move,
      arm: () => {
        this.#armed = true
      },
      release: () => this.release(),
      read: () => ({
        ...route?.snapshot(),
        moving: this.moving,
        events: this.#events.slice(),
        held: Boolean(this.#gate),
        active: this.active + this.draining,
        roots: outputs.size,
        images: Array.from(outputs.values()).reduce((n, r) => n + r.content.size, 0),
        retiredCount: trees.retiredCount,
      }),
    }
    this.#handle = handle
    ;(globalThis as ProofScope).__stationary = handle
  }
  record(event: unknown) {
    if (!this.#enabled) return
    if (this.#events.length >= MAX_PROOF_EVENTS) this.#events.shift()
    this.#events.push(event)
  }
  hold(updates: readonly Payload[]) {
    if (!this.#armed || updates.length < 2) return
    this.#armed = false
    this.#gate = Promise.withResolvers<void>()
    return this.#gate.promise
  }
  release() {
    this.#gate?.resolve()
    this.#gate = undefined
  }
  dispose() {
    this.release()
    if (!this.#handle) return
    const scope = globalThis as ProofScope
    if (scope.__stationary === this.#handle) delete scope.__stationary
  }
}

class Output {
  readonly content = new Map<string, Content>()
  readonly lifetime = new AbortController()
  readonly root: Payload
  host: HTMLElement
  readonly #ports: Ports
  readonly #proof: StationaryProof
  readonly #unplaced: Map<string, UnplacedSurface>
  readonly #opening: Promise<SoftwareOutput>
  #topology = new AbortController()
  #destinationWatch?: AbortController
  #committedImages = new Set<SoftwareImage>()
  #tail = Promise.resolve()
  #fit?: Fit
  #registration?: Registration
  #closed = false
  constructor(
    ports: Ports,
    proof: StationaryProof,
    unplaced: Map<string, UnplacedSurface>,
    root: Payload,
    host: HTMLElement,
  ) {
    this.root = root
    this.host = host
    this.#proof = proof
    this.#ports = ports
    this.#unplaced = unplaced
    this.#opening = this.#open().catch((error) => {
      this.#stop(error)
      throw error
    })
  }
  #stop(reason: unknown) {
    if (!this.lifetime.signal.aborted) this.#ports.stop(reason)
  }
  async #open() {
    const binding = this.#ports.presentation()
    if (!binding || binding.aborted) throw Error('Missing live presentation')
    binding.addEventListener('abort', () => this.#stop(Error('Presentation retired')), {
      once: true,
      signal: this.lifetime.signal,
    })
    const { connectionGen, bufferWidth, bufferHeight } = this.root
    const display = await this.#ports.display()
    this.lifetime.signal.throwIfAborted()
    if (!display.createSoftwareOutput) throw Error('Missing private display')
    const output = await display.createSoftwareOutput(connectionGen, bufferWidth, bufferHeight)
    const lost = () => this.#stop(Error('Software display retired'))
    if (output.retired.aborted) lost()
    else
      output.retired.addEventListener('abort', lost, { once: true, signal: this.lifetime.signal })
    return output
  }
  #run<T>(fn: (output: SoftwareOutput) => Promise<T>): Promise<T> {
    const result = this.#tail.then(async () => {
      const out = await this.#opening
      this.lifetime.signal.throwIfAborted()
      return fn(out)
    })
    this.#tail = result.then(
      () => {},
      () => {},
    )
    return result
  }
  async #upload(
    output: SoftwareOutput,
    updates: readonly Payload[],
  ): Promise<UploadResult | undefined> {
    const changes = []
    const contents: Content[] = []
    const unplacedKeys: string[] = []
    for (const payload of updates) {
      const frame = this.#ports.frame(payload)
      if (!frame) continue
      const key = keyOf(payload)
      const stored = this.content.get(key) ?? (await this.#allocate(output, payload))
      const saved = !stored.hasBase ? this.#unplaced.get(key) : undefined
      const uploadFrame = saved
        ? mergeUnplacedFrame(cloneUnplaced(saved), payload, frame).frame
        : frame
      if (saved) unplacedKeys.push(key)
      contents.push(stored)
      changes.push({ image: stored.image, frame: uploadFrame, sequence: ++stored.sequence })
    }
    if (!changes.length) return undefined
    const batch = await output.stage(changes)
    return { batch, contents, unplacedKeys }
  }
  async #allocate(output: SoftwareOutput, payload: Payload) {
    const { connectionGen, surfaceId, surfaceIncarnation } = payload
    const key = keyOf(payload)
    const image = key === keyOf(this.root) ? output.root : await output.createImage()
    this.lifetime.signal.throwIfAborted()
    const content: Content = {
      connectionGen,
      surfaceId,
      surfaceIncarnation,
      image,
      sequence: 0,
      hasBase: false,
    }
    this.content.set(key, content)
    return content
  }
  #commitUpload(upload: UploadResult | undefined): void {
    if (!upload) return
    for (const content of upload.contents) content.hasBase = true
    for (const key of upload.unplacedKeys) this.#unplaced.delete(key)
  }
  #prepareOrThrow(stage: Stage, initialTopology: AbortSignal, fallback: string): Candidate {
    const result = stage.prepareResult()
    if (result.status === StageStatus.Ready) return result.prepared
    if (result.status === StageStatus.Obsolete || initialTopology.aborted)
      throw new TopologyCancelled('Topology superseded')
    throw Error(fallback)
  }
  #commitContext(commitId: number, updates: readonly Payload[]) {
    const ids = updates.map((u) => u.surfaceId)
    const log = (op: StepName) =>
      this.#proof.record({ op, root: this.root.surfaceId, ids, commitId })
    return { log, initialTopology: this.#topology.signal }
  }
  async #adoptUnplaced(
    output: SoftwareOutput,
    shown: readonly { readonly key: string }[],
    skip?: ReadonlySet<string>,
  ): Promise<boolean> {
    const pending: { key: string; entry: UnplacedSurface }[] = []
    for (const { key } of shown) {
      if (skip?.has(key) || this.content.get(key)?.hasBase) continue
      const entry = this.#unplaced.get(key)
      if (entry) pending.push({ key, entry })
    }
    if (!pending.length) return false
    const changes = []
    const adopted: Content[] = []
    for (const { key, entry } of pending) {
      const stored = this.content.get(key) ?? (await this.#allocate(output, entry.payload))
      adopted.push(stored)
      changes.push({
        image: stored.image,
        frame: cloneFrame(entry.frame),
        sequence: ++stored.sequence,
      })
    }
    const batch = await output.stage(changes)
    try {
      await output.retain(batch)
      for (const stored of adopted) stored.hasBase = true
      for (const { key } of pending) this.#unplaced.delete(key)
      return true
    } finally {
      if (!output.retired.aborted) await batch.discard()
    }
  }
  async #publishLateUnplaced(output: SoftwareOutput): Promise<void> {
    const adopted = await this.#adoptUnplaced(output, this.#ports.trees.shownOf(keyOf(this.root)))
    if (!adopted) return
    const signal = AbortSignal.any([this.lifetime.signal, this.#topology.signal])
    await this.#presentSurviving(output, signal, Step.Retained)
  }
  async #presentStaged(
    output: SoftwareOutput,
    stage: Stage,
    initialTopology: AbortSignal,
    updates: readonly Payload[],
    upload: UploadResult | undefined,
    onInstalled: (cold: boolean) => void,
  ): Promise<boolean> {
    let prepared: Candidate | undefined
    try {
      prepared = this.#prepareOrThrow(stage, initialTopology, 'Obsolete proposal')
      const inBatch = upload?.unplacedKeys.length ? new Set(upload.unplacedKeys) : undefined
      await this.#adoptUnplaced(output, prepared.shown, inBatch)
      const cold = await this.#present(output, prepared, upload, onInstalled)
      const fit = prepared.fitted
      if (fit) this.#ports.applied(updates, fit)
      await this.#publishLateUnplaced(output)
      return cold
    } finally {
      prepared?.rollback()
      if (!output.retired.aborted) await upload?.batch.discard()
    }
  }
  async #runOpen<T>(fn: (output: SoftwareOutput) => Promise<T>): Promise<T> {
    try {
      return await this.#run(fn)
    } catch (error) {
      if (this.#closed && !(error instanceof TopologyCancelled))
        throw new TopologyCancelled('Output closed')
      throw error
    }
  }
  async #abortIfClosed(batch?: SoftwareBatch): Promise<void> {
    if (!this.#closed) return
    await batch?.discard().catch(() => {})
    throw new TopologyCancelled('Output closed')
  }
  async submit(commitId: number, updates: readonly Payload[], stage: Stage): Promise<boolean> {
    const { log, initialTopology } = this.#commitContext(commitId, updates)
    const upload = await this.#runOpen((output) => this.#upload(output, updates))
    await this.#abortIfClosed(upload?.batch)
    this.lifetime.signal.throwIfAborted()
    log(Step.Staged)
    const pause = this.#proof.hold(updates)
    if (pause) {
      log(Step.Held)
      await pause
    }
    await this.#abortIfClosed(upload?.batch)
    const hasFrameCallbacks = updates.some((p) => p.hasFrameCallbacks)
    const onInstalled = (cold: boolean) => {
      log(Step.Installed)
      if (cold && hasFrameCallbacks) this.#ports.coldFramePresented?.(updates)
    }
    const cold = await this.#runOpen((output) =>
      this.#presentStaged(output, stage, initialTopology, updates, upload, onInstalled),
    )
    log(Step.Done)
    return cold && hasFrameCallbacks
  }
  async retainUpdate(commitId: number, updates: readonly Payload[], stage: Stage) {
    const { log, initialTopology } = this.#commitContext(commitId, updates)
    await this.#runOpen(async (output) => {
      const upload = await this.#upload(output, updates)
      this.lifetime.signal.throwIfAborted()
      log(Step.Staged)
      let prepared: Candidate | undefined
      try {
        prepared = this.#prepareOrThrow(stage, initialTopology, 'Obsolete unplaced proposal')
        if (upload) {
          await output.retain(upload.batch)
          this.#commitUpload(upload)
        }
        if (!prepared.promote()) throw Error('Stale unplaced geometry')
        log(Step.Retained)
      } finally {
        prepared?.rollback()
        if (!output.retired.aborted) await upload?.batch.discard()
      }
    })
    log(Step.Done)
  }
  #survivingLayers() {
    return this.#ports.trees.shownOf(keyOf(this.root)).map(({ key, x, y }) => {
      const content = this.content.get(key)
      if (!content) throw Error('Image missing from surviving root')
      return { image: content.image, x, y }
    })
  }
  async #presentSurviving(
    output: SoftwareOutput,
    signal: AbortSignal,
    step: StepName = Step.Unlinked,
  ) {
    if (signal.aborted || !this.#fit) return
    const host = this.host
    const fit = this.#fit
    const layers = this.#survivingLayers()
    let consumed = false
    const current = () =>
      !signal.aborted &&
      this.host === host &&
      host.isConnected &&
      this.#ports.mount(fit.key) === host &&
      Boolean(this.#registration?.current())
    const installed = (canvas: HTMLCanvasElement) => {
      consumed = true
      if (signal.aborted) throw Error('Stale unlink recompose')
      canvas.dataset.surface = String(this.root.surfaceId)
      canvas.className = WAYLAND_CANVAS_CLASS
      this.#committedImages = new Set(layers.map((layer) => layer.image))
      this.#proof.record({ op: step, root: this.root.surfaceId })
    }
    try {
      await output.present({ host, signal, current, installed }, layers)
    } catch (error) {
      if (consumed) this.#stop(error)
      if (!signal.aborted) throw error
    }
  }
  #drain(work: (output: SoftwareOutput) => Promise<void>, ignore?: AbortSignal) {
    this.#proof.draining++
    void this.#run(work)
      .catch((error) => {
        if (this.lifetime.signal.aborted || ignore?.aborted) return
        this.#proof.record({ op: Step.Failed, error: String(error) })
        this.#stop(error)
      })
      .finally(() => {
        this.#proof.draining--
      })
  }
  recompose() {
    this.#topology.abort()
    this.#topology = new AbortController()
    const topology = this.#topology.signal
    this.#drain(
      (output) => this.#presentSurviving(output, AbortSignal.any([this.lifetime.signal, topology])),
      topology,
    )
  }
  retireImage(key: string, recomposeFirst: boolean) {
    const content = this.content.get(key)
    if (!content) return
    this.content.delete(key)
    if (recomposeFirst) {
      this.#topology.abort()
      this.#topology = new AbortController()
    }
    this.#drain(async (output) => {
      while (this.#committedImages.has(content.image) && !this.lifetime.signal.aborted) {
        const topology = this.#topology.signal
        await this.#presentSurviving(output, AbortSignal.any([this.lifetime.signal, topology]))
      }
      this.lifetime.signal.throwIfAborted()
      await output.retire(content.image)
      this.#proof.record({
        op: Step.Retired,
        root: this.root.surfaceId,
        id: content.surfaceId,
      })
    })
  }
  #layers(candidate: Candidate) {
    return candidate.shown.map(({ key, x, y }) => {
      const content = this.content.get(key)
      if (!content) throw Error('Image missing from selected root')
      return { image: content.image, x, y }
    })
  }
  #matches(fit: Fit) {
    const prior = this.#fit
    const { x, y, width, height } = fit.window
    if (x < 0 || y < 0 || x + width > fit.surface.width || y + height > fit.surface.height)
      return false
    if (!prior) return true
    return (
      x === prior.window.x &&
      y === prior.window.y &&
      width === prior.window.width &&
      height === prior.window.height
    )
  }
  async #present(
    output: SoftwareOutput,
    candidate: Candidate,
    upload: UploadResult | undefined,
    installed: (cold: boolean) => void,
  ): Promise<boolean> {
    const fit = candidate.fitted
    const host = this.host
    if (!fit || fit.value !== host || !this.#matches(fit))
      throw Error('Unsupported stationary placement')
    const layers = this.#layers(candidate)
    const cold = !this.#fit
    if (cold) {
      host.hidden = true
      host.ownerDocument.body.append(host)
    }
    let placement: Registration | null = null
    let accepted = false
    let consumed = false
    const topology = this.#topology.signal
    const signal = AbortSignal.any([this.lifetime.signal, topology])
    const current = () => {
      if (signal.aborted || !candidate.valid() || !host.isConnected) return false
      if (this.#ports.mount(fit.key) !== host || (cold && placement)) return false
      if (cold) placement = this.#ports.register(fit)
      return candidate.valid() && Boolean((placement ?? this.#registration)?.current())
    }
    const onInstall = (canvas: HTMLCanvasElement) => {
      consumed = true
      if (signal.aborted || !candidate.promote()) throw Error('Stale geometry at install')
      this.#commitUpload(upload)
      canvas.dataset.surface = String(this.root.surfaceId)
      canvas.className = WAYLAND_CANVAS_CLASS
      this.#fit = fit
      this.#committedImages = new Set(layers.map((layer) => layer.image))
      host.hidden = false
      if (placement) this.#registration = placement
      if (placement && !placement.commit()) throw Error('Lost registration at install')
      accepted = true
      installed(cold)
    }
    try {
      await output.present({ host, signal, current, installed: onInstall }, layers, upload?.batch)
      this.lifetime.signal.throwIfAborted()
      if (!accepted) throw Error('Missing installation')
      return cold
    } catch (error) {
      if (consumed) this.#stop(error)
      if (!consumed && this.#closed) throw new TopologyCancelled('Output closed')
      if (!consumed && !this.lifetime.signal.aborted && (topology.aborted || candidate.obsolete()))
        throw new TopologyCancelled('Topology superseded')
      throw error
    } finally {
      if (!consumed) this.#rollback(placement, candidate, cold)
    }
  }
  #rollback(placement: Registration | null, candidate: Candidate, cold: boolean) {
    placement?.discard()
    candidate.rollback()
    if (cold) this.host.remove()
  }
  #watchDestination(destination: SurfaceDestination, host: HTMLElement) {
    this.#destinationWatch?.abort()
    const watch = new AbortController()
    this.#destinationWatch = watch
    const signal = AbortSignal.any([this.lifetime.signal, watch.signal])
    destination.lifetime.addEventListener(
      'abort',
      () => {
        if (this.host === host) this.#stop(Error('Lost output'))
      },
      { once: true, signal },
    )
  }
  move(route: Crossing, destination: SurfaceDestination, refuse?: MoveRefusalValue) {
    const source = this.host
    const previous = this.#registration
    if (!previous || !previous.current()) return Promise.resolve(false)
    const accept = (fit: Fit, registration: Registration) => {
      this.#fit = fit
      this.#registration = registration
      this.host = fit.value
      this.#watchDestination(destination, fit.value)
    }
    return this.#run(async (output) => {
      if (!this.#fit || this.host !== source || this.#registration !== previous) return false
      const signal = AbortSignal.any([this.lifetime.signal, this.#topology.signal])
      return relocate(output, {
        fit: this.#fit,
        previous,
        destination,
        route,
        refuse,
        trees: this.#ports.trees,
        signal,
        stop: (error) => this.#stop(error),
        accept,
      })
    }).catch(() => false)
  }
  async close() {
    this.#closed = true
    this.#destinationWatch?.abort()
    this.#topology.abort()
    this.lifetime.abort()
    this.#proof.release()
    this.content.clear()
    this.#committedImages.clear()
    const output = await this.#opening.catch(() => null)
    await output?.dispose()
  }
}

export class Stationary {
  readonly #outputs = new Map<string, Output>()
  readonly #unplaced = new Map<string, UnplacedSurface>()
  readonly #readScopes = new Map<number, () => void>()
  readonly #proof: StationaryProof
  readonly #ports: Ports
  constructor(ports: Ports) {
    this.#proof = new StationaryProof(this.#outputs, ports.trees, ports.crossing)
    this.#ports = ports
  }
  probe(msg: StationaryProbe) {
    if (msg.phase === StationaryPhase.Read) {
      if (!this.#readScopes.has(msg.updateId)) {
        this.#readScopes.set(msg.updateId, this.#ports.trees.trackRetirement())
      }
      return
    }
    if (msg.phase === StationaryPhase.Done) this.#releaseReadScope(msg.updateId)
  }
  #releaseReadScope(commitId: number) {
    const release = this.#readScopes.get(commitId)
    if (!release) return
    this.#readScopes.delete(commitId)
    release()
  }
  #releaseAllReadScopes() {
    for (const release of this.#readScopes.values()) release()
    this.#readScopes.clear()
  }
  find(key: string): InputTarget | undefined {
    for (const output of this.#outputs.values()) {
      const image = output.content.get(key)
      if (image) return image
    }
  }
  async commit(commitId: number, updates: readonly Payload[]): Promise<boolean> {
    this.#proof.active++
    try {
      return await this.#apply(commitId, updates)
    } catch (error) {
      if (error instanceof TopologyCancelled) {
        this.#proof.record({ op: Step.Cancelled, commitId })
        this.#ports.cancelled?.(updates)
        return false
      }
      this.#proof.record({ op: Step.Failed, commitId, error: String(error) })
      this.#ports.failed(updates, error)
      return false
    } finally {
      this.#releaseReadScope(commitId)
      this.#proof.active--
    }
  }
  async #apply(commitId: number, updates: readonly Payload[]): Promise<boolean> {
    const trees = this.#ports.trees
    for (const p of updates) {
      const id = keyOf(p)
      if (!trees.isRetired(id)) trees.announce(id)
    }
    const arrivals = updates.map(arrived)
    const staged = trees.stageResult(arrivals)
    if (staged.status === StageStatus.Obsolete) throw new TopologyCancelled('Obsolete topology')
    if (staged.status !== StageStatus.Ready) throw Error('Invalid tree commit')
    const { stage } = staged
    try {
      return await this.#executeStaged(commitId, updates, stage)
    } finally {
      stage.discard()
    }
  }
  #promotePrepared(stage: Stage, fallback: string): void {
    const result = stage.prepareResult()
    if (result.status === StageStatus.Obsolete) throw new TopologyCancelled('Topology superseded')
    if (result.status !== StageStatus.Ready || !result.prepared.promote()) throw Error(fallback)
  }
  #commitUnplaced(stage: Stage, update: Payload): void {
    const id = keyOf(update)
    const frame = this.#ports.frame(update)
    if (!frame) {
      this.#promotePrepared(stage, 'Invalid initial geometry')
      if (update.unmapped) this.#unplaced.delete(id)
      return
    }
    const result = stage.prepareResult()
    if (result.status === StageStatus.Obsolete) throw new TopologyCancelled('Topology superseded')
    if (result.status !== StageStatus.Ready) throw Error('Invalid unplaced geometry')
    try {
      const merged = mergeUnplacedFrame(this.#unplaced.get(id), update, frame)
      if (!result.prepared.promote()) throw Error('Invalid unplaced geometry')
      this.#unplaced.set(id, merged)
    } finally {
      result.prepared.rollback()
    }
  }
  async #executeStaged(
    commitId: number,
    updates: readonly Payload[],
    stage: Stage,
  ): Promise<boolean> {
    const trees = this.#ports.trees
    const key = stage.rootKey
    if (!key) {
      const update = updates.length === 1 ? updates[0] : undefined
      if (!update) throw Error('No owner for software commit')
      const id = keyOf(update)
      const owner = Array.from(this.#outputs.values()).find((o) => o.content.has(id))
      if (owner && update.pixels) {
        await owner.retainUpdate(commitId, updates, stage)
        return false
      }
      if (!owner && trees.hasClosedRetainedRoot(id)) {
        throw new TopologyCancelled('Retained root closed')
      }
      this.#commitUnplaced(stage, update)
      return false
    }
    let output = this.#outputs.get(key)
    if (!output && !updates.some((p) => p.pixels)) {
      this.#promotePrepared(stage, 'Invalid initial geometry')
      return false
    }
    const root = updates.find((p) => keyOf(p) === key)
    if (!output) {
      const host = this.#ports.mount(key)
      if (!root?.pixels || !host) throw Error('Missing first root')
      output = new Output(this.#ports, this.#proof, this.#unplaced, root, host)
      this.#outputs.set(key, output)
    }
    for (const p of updates) {
      const id = keyOf(p)
      if (this.find(id) && !output.content.has(id)) throw Error('Image cannot cross trees')
    }
    return output.submit(commitId, updates, stage)
  }
  unlinked(host: HTMLElement) {
    for (const output of this.#outputs.values()) {
      if (output.host === host) output.recompose()
    }
  }
  retire(key: string, previousRoot: HTMLElement | null) {
    this.#unplaced.delete(key)
    if (this.#outputs.has(key)) {
      this.close(key)
      return
    }
    for (const output of this.#outputs.values()) {
      if (output.content.has(key)) {
        output.retireImage(key, previousRoot === output.host)
        return
      }
    }
  }
  forgetConnection(connectionGen: number) {
    const prefix = connectionPrefix(connectionGen)
    for (const key of Array.from(this.#unplaced.keys())) {
      if (key.startsWith(prefix)) this.#unplaced.delete(key)
    }
    this.#releaseAllReadScopes()
  }
  close(key: string) {
    const output = this.#outputs.get(key)
    if (!output) return
    this.#outputs.delete(key)
    this.#proof.draining++
    void output
      .close()
      .catch((error) => {
        this.#proof.record({ op: Step.Failed, error: String(error) })
        this.#ports.stop(error)
      })
      .finally(() => {
        this.#proof.draining--
      })
  }
  dispose() {
    for (const key of this.#outputs.keys()) this.close(key)
    this.#unplaced.clear()
    this.#releaseAllReadScopes()
    this.#proof.dispose()
  }
}
