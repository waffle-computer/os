import type {
  DisplayHost,
  DisplayHostGroupUpdate,
  DisplayHostRevisionCommit,
  DisplayHostShmFrame,
  DisplayHostSurface,
} from '../../../src/session/wayland'

interface PendingPresent {
  readonly frames: ReadonlyMap<number, DisplayHostShmFrame>
  readonly unmapCancels: boolean
  readonly apply: () => void
  readonly reject: (error: Error) => void
}

/**
 * Presents like the runtime's display: disposing a surface rejects its presents and revisions
 * in flight, and unmapping one rejects its revisions, each with a plain `Error`.
 */
export class FakeDisplay implements DisplayHost {
  /** Keep presents in flight until `settle` or `fail`. */
  hold = false
  presents = 0
  /** The frame each display surface shows, by surface id in creation order from 1. */
  readonly visible = new Map<number, DisplayHostShmFrame>()
  readonly #pending = new Set<PendingPresent>()
  #nextSurfaceId = 1

  get inFlight(): number {
    return this.#pending.size
  }

  createSurface(): DisplayHostSurface {
    const id = this.#nextSurfaceId++
    return {
      id,
      presentShm: (frame) => {
        this.presents++
        return this.#present(new Map([[id, frame]]), false, undefined)
      },
      unmap: () => {
        this.visible.delete(id)
        this.#cancel(id, 'Surface unmapped', (present) => present.unmapCancels)
      },
      dispose: () => {
        this.visible.delete(id)
        this.#cancel(id, 'Surface disposed', () => true)
      },
    }
  }

  stageRevision(
    group: number,
    revision: number,
    updates: readonly DisplayHostGroupUpdate[],
  ): Promise<DisplayHostRevisionCommit> {
    const frames = new Map(updates.map(({ surface, frame }) => [surface.id, frame]))
    const commit = { group, revision, latchedRevision: revision, applied: true }
    return this.#present(frames, true, commit)
  }

  settle(): void {
    for (const present of this.#take(() => true)) present.apply()
  }

  fail(error: Error): void {
    for (const present of this.#take(() => true)) present.reject(error)
  }

  #present<T>(
    frames: ReadonlyMap<number, DisplayHostShmFrame>,
    unmapCancels: boolean,
    value: T,
  ): Promise<T> {
    const { promise, resolve, reject } = Promise.withResolvers<T>()
    const apply = () => {
      for (const [id, frame] of frames) this.visible.set(id, frame)
      resolve(value)
    }
    if (!this.hold) {
      apply()
      return promise
    }
    this.#pending.add({ frames, unmapCancels, apply, reject })
    return promise
  }

  #cancel(id: number, reason: string, cancels: (present: PendingPresent) => boolean): void {
    const hit = this.#take((present) => present.frames.has(id) && cancels(present))
    for (const present of hit) present.reject(new Error(reason))
  }

  #take(matches: (present: PendingPresent) => boolean): PendingPresent[] {
    const taken = Array.from(this.#pending).filter(matches)
    for (const present of taken) this.#pending.delete(present)
    return taken
  }
}
