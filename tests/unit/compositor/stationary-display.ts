import type {
  SoftwareBatch,
  SoftwareChange,
  SoftwareImage,
  SoftwareOutput,
  SoftwareTarget,
} from '../../../src/session/wayland'
import { FakeDisplay } from './fake-display'

type Layers = Parameters<SoftwareOutput['present']>[1]

/** The compositor can submit another batch while a disjoint batch waits for selection. */
class Batch implements SoftwareBatch {
  constructor(
    readonly changes: readonly SoftwareChange[],
    readonly pending: Set<Batch>,
  ) {}

  async discard() {
    this.pending.delete(this)
  }
}

export class StationaryOutput implements SoftwareOutput {
  readonly root = { id: 1 }
  readonly #life = new AbortController()
  readonly retired = this.#life.signal
  readonly pending = new Set<Batch>()
  readonly uploads: (readonly SoftwareChange[])[] = []
  readonly decisions: Layers[] = []
  readonly sequences = new Map<SoftwareImage, number>()
  #next = this.root.id
  canvas?: HTMLCanvasElement
  target?: SoftwareTarget
  drain?: Promise<void>
  receipt?: Promise<void>
  pauseFrame = false
  refuse = false
  preflights = 0
  disposals = 0
  beforeInstall?: () => void
  afterStage?: () => void

  async attach(target: SoftwareTarget) {
    if (!this.allowLifecycle) throw Error('No export expected')
    this.target = target
    target.signal.throwIfAborted()
    if (!target.current()) throw Error('Stale destination')
    const canvas = target.host.ownerDocument.createElement('canvas')
    target.host.append(canvas)
    this.canvas = canvas
    target.installed(canvas)
  }
  async createImage() {
    return { id: ++this.#next }
  }

  async stage(changes: readonly SoftwareChange[]) {
    this.retired.throwIfAborted()
    this.uploads.push(changes)
    const batch = new Batch(changes, this.pending)
    this.pending.add(batch)
    if (this.afterStage) queueMicrotask(this.afterStage)
    return batch
  }

  async present(target: SoftwareTarget, layers: Layers, batch?: SoftwareBatch) {
    this.target = target
    if (this.pauseFrame) return waitForAbort(target.signal)
    target.signal.throwIfAborted()
    if (!target.current()) throw Error('Stale destination')
    this.preflights++
    if (this.refuse) throw Error('Refused before consumption')
    this.beforeInstall?.()
    this.canvas ??= target.host.ownerDocument.createElement('canvas')
    if (this.canvas.parentElement !== target.host) target.host.append(this.canvas)
    if (batch instanceof Batch) this.#consume(batch)
    this.decisions.push(layers)
    target.installed(this.canvas)
    await this.receipt
  }

  #consume(batch: Batch) {
    if (!this.pending.delete(batch)) throw Error('Unknown batch')
    for (const { image, sequence } of batch.changes) this.sequences.set(image, sequence)
  }

  lose() {
    this.canvas?.remove()
    this.#life.abort(Error('Display retired'))
  }

  async dispose() {
    this.disposals++
    this.lose()
    await this.drain
    this.pending.clear()
    this.sequences.clear()
  }

  readonly retiredImages: number[] = []
  readonly retainedBatches: (readonly SoftwareChange[])[] = []
  allowLifecycle = false

  async retire(image: SoftwareImage) {
    if (!this.allowLifecycle) throw Error('Unexpected retirement')
    this.retiredImages.push(image.id)
  }

  async retain(batch: SoftwareBatch) {
    if (!this.allowLifecycle) throw Error('Unexpected retain')
    if (batch instanceof Batch) {
      this.#consume(batch)
      this.retainedBatches.push(batch.changes)
    }
  }
}

async function waitForAbort(signal: AbortSignal) {
  signal.throwIfAborted()
  await new Promise<void>((resolve) =>
    signal.addEventListener('abort', () => resolve(), { once: true }),
  )
  signal.throwIfAborted()
}

export class StationaryDisplay extends FakeDisplay {
  readonly outputs: StationaryOutput[] = []
  failOpen = false
  onOpen?: (output: StationaryOutput) => void

  async createSoftwareOutput() {
    if (this.failOpen) throw Error('Failed to open output')
    const output = new StationaryOutput()
    this.outputs.push(output)
    this.onOpen?.(output)
    return output
  }
}
