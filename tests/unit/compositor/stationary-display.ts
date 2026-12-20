import { copyPackedRect } from '../../../src/compositor/tree/stationary'
import type {
  DisplayHostShmFrame,
  SoftwareBatch,
  SoftwareChange,
  SoftwareImage,
  SoftwareOutput,
  SoftwareTarget,
} from '../../../src/session/wayland'
import { FakeDisplay } from './fake-display'

type Layers = Parameters<SoftwareOutput['present']>[1]

const BYTES_PER_PIXEL = 4

function isCompleteFrame(frame: DisplayHostShmFrame): boolean {
  const rects = frame.packedRects ?? frame.damage
  if (!rects) return true
  return rects.some(
    (r) =>
      r.width > 0 &&
      r.height > 0 &&
      r.x <= 0 &&
      r.y <= 0 &&
      r.x + r.width >= frame.width &&
      r.y + r.height >= frame.height,
  )
}

function applyFrame(prior: Uint8Array | undefined, frame: DisplayHostShmFrame): Uint8Array {
  const dstStride = frame.width * BYTES_PER_PIXEL
  const src = new Uint8Array(frame.pixels)
  if (!frame.packedRects) {
    const next = new Uint8Array(frame.height * dstStride)
    const srcStride = frame.stride ?? dstStride
    for (let row = 0; row < frame.height; row++) {
      next.set(src.subarray(row * srcStride, row * srcStride + dstStride), row * dstStride)
    }
    return next
  }
  const next = prior ? new Uint8Array(prior) : new Uint8Array(frame.height * dstStride)
  for (const rect of frame.packedRects) copyPackedRect(src, next, dstStride, rect)
  return next
}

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
  readonly pixels = new Map<SoftwareImage, Uint8Array>()
  #next = this.root.id
  canvas?: HTMLCanvasElement
  target?: SoftwareTarget
  drain?: Promise<void>
  receipt?: Promise<void>
  pauseFrame = false
  refuse = false
  preflights = 0
  disposals = 0
  beforeCurrent?: () => Promise<void> | void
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
    for (const { image, frame, sequence } of changes) {
      const prior = this.sequences.get(image)
      if (!Number.isSafeInteger(sequence) || sequence < 1 || sequence <= (prior ?? 0)) {
        throw new RangeError('Stale image sequence')
      }
      if ((!prior || sequence !== prior + 1) && !isCompleteFrame(frame)) {
        throw Error('Missing initial pixels')
      }
    }
    this.uploads.push(changes)
    const batch = new Batch(changes, this.pending)
    this.pending.add(batch)
    if (this.afterStage) queueMicrotask(this.afterStage)
    return batch
  }

  async present(target: SoftwareTarget, layers: Layers, batch?: SoftwareBatch) {
    this.target = target
    if (this.pauseFrame) return waitForAbort(target.signal)
    if (this.beforeCurrent) await this.beforeCurrent()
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
    for (const { image, frame, sequence } of batch.changes) {
      this.sequences.set(image, sequence)
      this.pixels.set(image, applyFrame(this.pixels.get(image), frame))
    }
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
    this.pixels.clear()
  }

  readonly retiredImages: number[] = []
  readonly retainedBatches: (readonly SoftwareChange[])[] = []
  allowLifecycle = false

  async retire(image: SoftwareImage) {
    if (!this.allowLifecycle) throw Error('Unexpected retirement')
    this.retiredImages.push(image.id)
  }

  async retain(batch: SoftwareBatch) {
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
