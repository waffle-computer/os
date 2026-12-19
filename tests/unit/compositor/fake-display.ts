import {
  DisplayFormat,
  type DisplayHost,
  type DisplayHostGroupUpdate,
  type DisplayHostRevisionCommit,
  type DisplayHostShmFrame,
  type DisplayHostSurface,
} from '../../../src/session/wayland'

const PresentStage = {
  /** A `presentShm`, posted to the display worker. Only disposing its surface rejects it. */
  Posted: 'posted',
  /** A revision waiting for the page's animation frame. Unmapping or disposing rejects it. */
  Staged: 'staged',
  /** A revision the page told the worker to show. Nothing but the worker's answer settles it. */
  Latching: 'latching',
} as const

type PresentStageValue = (typeof PresentStage)[keyof typeof PresentStage]

interface PendingPresent {
  readonly surfaces: ReadonlySet<number>
  /** What the worker will show: the surfaces unmapped since the present have dropped out. */
  readonly frames: Map<number, DisplayHostShmFrame>
  stage: PresentStageValue
  readonly resolve: () => void
  readonly reject: (error: Error) => void
}

/**
 * Presents like the runtime's display (`owner.ts` and `revision-latch.ts` in
 * `@waffle-os/runtime`). Its worker runs unmaps and disposals in the order they were posted, so
 * one that follows a present or a latch hides that frame without failing it.
 */
export class FakeDisplay implements DisplayHost {
  /** Keep presents in flight until `settle` or `fail`. */
  hold = false
  presents = 0
  /** Hears of each frame that comes on screen, or of `null` for a surface that has none any more. */
  onScreen: (surface: number, frame: DisplayHostShmFrame | null) => void = () => {}
  /** The frame each display surface shows, by surface id in creation order from 1. */
  readonly visible = new Map<number, DisplayHostShmFrame>()
  /** The canvas of each display surface that is not disposed. */
  readonly canvases = new Map<number, HTMLCanvasElement>()
  readonly #pending = new Set<PendingPresent>()
  readonly #disposed = new Set<number>()
  #nextSurfaceId = 1

  get inFlight(): number {
    return this.#pending.size
  }

  createSurface(canvas: HTMLCanvasElement): DisplayHostSurface {
    const id = this.#nextSurfaceId++
    this.canvases.set(id, canvas)
    return {
      id,
      presentShm: (frame) => {
        if (this.#disposed.has(id)) throw new Error('Surface lost')
        this.presents++
        return this.#present(new Map([[id, frame]]), PresentStage.Posted, undefined)
      },
      unmap: () => {
        if (this.#disposed.has(id)) return
        this.#reject(id, 'Surface unmapped', [PresentStage.Staged])
        this.#hide(id)
      },
      dispose: () => {
        if (this.#disposed.has(id)) return
        this.#disposed.add(id)
        this.canvases.delete(id)
        this.#reject(id, 'Surface disposed', [PresentStage.Staged, PresentStage.Posted])
        this.#hide(id)
      },
    }
  }

  stageRevision(
    group: number,
    revision: number,
    updates: readonly DisplayHostGroupUpdate[],
  ): Promise<DisplayHostRevisionCommit> {
    if (updates.some(({ surface }) => this.#disposed.has(surface.id))) {
      throw new Error('Surface unavailable')
    }
    const frames = new Map(updates.map(({ surface, frame }) => [surface.id, frame]))
    if (frames.size !== updates.length) throw new Error('Duplicate surface in revision')
    const commit = { group, revision, latchedRevision: revision, applied: true }
    return this.#present(frames, PresentStage.Staged, commit)
  }

  /** A square WebGPU frame is on screen. Those come from the client, so the page has no pixels. */
  showGpu(id: number, size: number): void {
    const pixels = new ArrayBuffer(0)
    this.visible.set(id, { width: size, height: size, format: DisplayFormat.Xrgb8888, pixels })
  }

  /** The page's animation frame: asks the worker to show every staged revision. */
  latch(): void {
    for (const present of this.#pending) {
      if (present.stage === PresentStage.Staged) present.stage = PresentStage.Latching
    }
  }

  /** The worker shows and acknowledges everything in flight. */
  settle(): void {
    for (const present of this.#take(() => true)) present.resolve()
  }

  fail(error: Error): void {
    for (const present of this.#take(() => true)) present.reject(error)
  }

  #present<T>(
    frames: Map<number, DisplayHostShmFrame>,
    stage: PresentStageValue,
    value: T,
  ): Promise<T> {
    const { promise, resolve, reject } = Promise.withResolvers<T>()
    const show = () => {
      for (const [id, frame] of frames) {
        this.visible.set(id, frame)
        this.onScreen(id, frame)
      }
      resolve(value)
    }
    if (!this.hold) {
      show()
      return promise
    }
    this.#pending.add({ surfaces: new Set(frames.keys()), frames, stage, resolve: show, reject })
    return promise
  }

  /** Clears a surface, and its part in everything already on the way to the worker. */
  #hide(id: number): void {
    this.visible.delete(id)
    this.onScreen(id, null)
    for (const present of this.#pending) present.frames.delete(id)
  }

  #reject(id: number, reason: string, stages: readonly PresentStageValue[]): void {
    const hit = this.#take((present) => present.surfaces.has(id) && stages.includes(present.stage))
    for (const present of hit) present.reject(new Error(reason))
  }

  #take(matches: (present: PendingPresent) => boolean): PendingPresent[] {
    const taken = Array.from(this.#pending).filter(matches)
    for (const present of taken) this.#pending.delete(present)
    return taken
  }
}
