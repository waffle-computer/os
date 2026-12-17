import type {
  DisplayHost,
  DisplayHostGroupUpdate,
  DisplayHostRevisionCommit,
  DisplayHostSurface,
} from '../../../src/session/wayland'

interface PendingPresent {
  readonly surfaceIds: readonly number[]
  readonly unmapCancels: boolean
  readonly settle: () => void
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
  readonly #pending = new Set<PendingPresent>()
  #nextSurfaceId = 1

  get inFlight(): number {
    return this.#pending.size
  }

  createSurface(): DisplayHostSurface {
    const id = this.#nextSurfaceId++
    return {
      id,
      presentShm: () => {
        this.presents++
        return this.#present([id], false, undefined)
      },
      unmap: () => this.#cancel(id, 'Surface unmapped', (present) => present.unmapCancels),
      dispose: () => this.#cancel(id, 'Surface disposed', () => true),
    }
  }

  stageRevision(
    group: number,
    revision: number,
    updates: readonly DisplayHostGroupUpdate[],
  ): Promise<DisplayHostRevisionCommit> {
    const ids = updates.map((update) => update.surface.id)
    const commit = { group, revision, latchedRevision: revision, applied: true }
    return this.#present(ids, true, commit)
  }

  settle(): void {
    for (const present of this.#take(() => true)) present.settle()
  }

  fail(error: Error): void {
    for (const present of this.#take(() => true)) present.reject(error)
  }

  #present<T>(surfaceIds: readonly number[], unmapCancels: boolean, value: T): Promise<T> {
    if (!this.hold) return Promise.resolve(value)
    const { promise, resolve, reject } = Promise.withResolvers<T>()
    this.#pending.add({ surfaceIds, unmapCancels, settle: () => resolve(value), reject })
    return promise
  }

  #cancel(id: number, reason: string, cancels: (present: PendingPresent) => boolean): void {
    const hit = this.#take((present) => present.surfaceIds.includes(id) && cancels(present))
    for (const present of hit) present.reject(new Error(reason))
  }

  #take(matches: (present: PendingPresent) => boolean): PendingPresent[] {
    const taken = Array.from(this.#pending).filter(matches)
    for (const present of taken) this.#pending.delete(present)
    return taken
  }
}
