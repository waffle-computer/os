import type { Runtime } from '@waffle-os/runtime'
import { checkpoint } from './disk'
import type { CheckpointResult } from './host-commands'
import { OWNERSHIP_LOST_MESSAGE } from './session-contract'
import { describe } from './storage'

const UNAVAILABLE = 'Session unavailable.'

/** A close joins the same queue as guest and page saves, including a failed save. */
export class Saves {
  private pending: Promise<CheckpointResult> = Promise.resolve({ ok: true })

  drain(): Promise<CheckpointResult> {
    return this.pending
  }

  save(runtime: Runtime | undefined, report: (error?: string) => void): Promise<CheckpointResult> {
    if (!runtime) return Promise.resolve({ ok: false, error: UNAVAILABLE })
    this.pending = this.pending.then(async (): Promise<CheckpointResult> => {
      if (runtime.filesystem.ownershipLost) return { ok: false, error: OWNERSHIP_LOST_MESSAGE }
      try {
        await checkpoint(runtime.filesystem)
      } catch (error) {
        const message = `Could not save. ${describe(error)}`
        report(message)
        return { ok: false, error: message }
      }
      report()
      return { ok: true }
    })
    return this.pending
  }
}
