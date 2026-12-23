import type { Runtime } from '@waffle-os/runtime'
import type { CheckpointResult } from './host-commands'
import { describe } from './storage'

const NO_SESSION: CheckpointResult = { ok: false, error: 'Session unavailable.' }
const OWNERSHIP_LOST: CheckpointResult = {
  ok: false,
  error: 'Workspace ownership was lost. Session paused.',
}

/** Saves the disk, one flush after the other. */
export class DiskSaves {
  private last: Promise<CheckpointResult> = Promise.resolve({ ok: true })

  /** Resolves with the last save that was asked for. A save never rejects. */
  get settled(): Promise<CheckpointResult> {
    return this.last
  }

  /** `report` hears why the save failed, or nothing if it did not. */
  save(
    runtime: Runtime | undefined,
    report: (saveError?: string) => void,
  ): Promise<CheckpointResult> {
    if (!runtime) return Promise.resolve(NO_SESSION)
    this.last = this.last.then(async (): Promise<CheckpointResult> => {
      if (runtime.filesystem.ownershipLost) return OWNERSHIP_LOST
      try {
        await runtime.filesystem.flush()
        report()
        return { ok: true }
      } catch (error) {
        const saveError = `Could not save. ${describe(error)}`
        report(saveError)
        return { ok: false, error: saveError }
      }
    })
    return this.last
  }
}
