export const RevisionPhase = {
  Staged: 'staged',
  Ready: 'ready',
  Latched: 'latched',
  Applied: 'applied',
} as const

export type RevisionPhaseValue = (typeof RevisionPhase)[keyof typeof RevisionPhase]

export interface StagedRevision<T> {
  readonly groupId: string
  readonly revision: number
  readonly payload: T
  phase: RevisionPhaseValue
}

/**
 * Coordinates the page-side rAF revision latch for synchronized surface groups:
 * 1. `stage()` records a new revision (keeping the active/applied revision visible).
 * 2. `markReady()` marks a staged revision ready once the display worker finishes uploads.
 * 3. `latchReady()` picks the newest ready revision per group on `requestAnimationFrame`
 *    (superseding any older unlatched revisions) and returns it to the display worker.
 * 4. `acknowledge()` retires the latched revision, applying DOM geometry & hit-testing atomically.
 */
export class FrameRevisionLatch<T> {
  readonly #groups = new Map<
    string,
    {
      active: StagedRevision<T> | null
      latched: StagedRevision<T> | null
      queue: StagedRevision<T>[]
    }
  >()

  stage(groupId: string, revision: number, payload: T): StagedRevision<T> {
    const group = this.#ensureGroup(groupId)
    const entry: StagedRevision<T> = {
      groupId,
      revision,
      payload,
      phase: RevisionPhase.Staged,
    }
    group.queue.push(entry)
    return entry
  }

  markReady(groupId: string, revision: number): boolean {
    const group = this.#groups.get(groupId)
    if (!group) return false
    const entry = group.queue.find((item) => item.revision === revision)
    if (!entry || entry.phase !== RevisionPhase.Staged) return false
    entry.phase = RevisionPhase.Ready
    return true
  }

  latchReady(): { latched: StagedRevision<T>[]; superseded: StagedRevision<T>[] } {
    const latched: StagedRevision<T>[] = []
    const superseded: StagedRevision<T>[] = []

    for (const group of this.#groups.values()) {
      if (group.latched !== null) continue
      let newestReadyIdx = -1
      for (let i = group.queue.length - 1; i >= 0; i--) {
        if (group.queue[i]!.phase === RevisionPhase.Ready) {
          newestReadyIdx = i
          break
        }
      }
      if (newestReadyIdx < 0) continue

      for (let i = 0; i < newestReadyIdx; i++) {
        superseded.push(group.queue[i]!)
      }
      const chosen = group.queue[newestReadyIdx]!
      group.queue = group.queue.slice(newestReadyIdx + 1)
      chosen.phase = RevisionPhase.Latched
      group.latched = chosen
      latched.push(chosen)
    }

    return { latched, superseded }
  }

  acknowledge(groupId: string, revision: number): StagedRevision<T> | null {
    const group = this.#groups.get(groupId)
    if (!group || !group.latched || group.latched.revision !== revision) return null
    const applied = group.latched
    applied.phase = RevisionPhase.Applied
    group.latched = null
    group.active = applied
    return applied
  }

  activeRevision(groupId: string): StagedRevision<T> | null {
    return this.#groups.get(groupId)?.active ?? null
  }

  removeGroup(groupId: string): StagedRevision<T>[] {
    const group = this.#groups.get(groupId)
    if (!group) return []
    const dropped: StagedRevision<T>[] = []
    if (group.latched) dropped.push(group.latched)
    for (const item of group.queue) dropped.push(item)
    this.#groups.delete(groupId)
    return dropped
  }

  #ensureGroup(groupId: string) {
    let group = this.#groups.get(groupId)
    if (!group) {
      group = { active: null, latched: null, queue: [] }
      this.#groups.set(groupId, group)
    }
    return group
  }
}
