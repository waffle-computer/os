import { RuntimeFileError, VfsErrorCode } from '@waffle-os/runtime'
import type { Attempt } from './attempt'
import { DownloadError } from './download'
import { FailedLoad } from './load'
import { HaltReason, Phase, Remedy, type State } from './state'

/**
 * Asks whether an update removed the file of a Worker that a boot needs. It ends with `signal`, and
 * never rejects.
 */
export type CheckWorkers = (signal: AbortSignal) => Promise<boolean>

/** The codes of a lost storage Worker, which can have other causes too. The rest have advice of their own. */
const WORKER_CODES: readonly VfsErrorCode[] = [VfsErrorCode.IoError, VfsErrorCode.OwnerLost]

/** Whether `cause` is about a file that did not arrive, which has its own recovery. */
export function namesFile(cause: unknown): boolean {
  return [FailedLoad, DownloadError, RuntimeFileError].some((kind) => cause instanceof kind)
}

/**
 * Whether a proven update may offer Reload for what `attempt` ended in. The check does not say that
 * a missing Worker caused the failure. It proves that another build is live and that the server no
 * longer has a file every start needs, so Retry can work only while the browser still has that file
 * in its cache. The original message stays as the detail, since Reload does not repair another cause.
 *
 * It says no where another remedy is better or a reload brings nothing. `dismissed` says that the
 * user is closing the session, or has closed it.
 */
export function mayOfferUpdate(
  { pinned, explained, shellWorked, ran }: Attempt,
  { phase, haltReason, saveError, code, remedy = Remedy.Retry }: State,
  dismissed: boolean,
): boolean {
  if (dismissed || pinned || explained || shellWorked) return false
  if (phase === Phase.Closed) return haltReason === HaltReason.InitExited && !saveError
  if (phase !== Phase.Failed || ran || remedy !== Remedy.Retry) return false
  return !code || WORKER_CODES.includes(code)
}

/** The running check of the failure on the screen. It ends with that failure. */
export class WorkerCheck {
  private running?: AbortController

  /** Another state replaces the failure, or the user dismissed it. */
  end(): void {
    this.running?.abort()
    this.running = undefined
  }

  /** Calls `proven` if an update removed a file, unless the check ended before that. */
  async run(check: CheckWorkers, proven: () => void): Promise<void> {
    this.end()
    const running = new AbortController()
    this.running = running
    const updated = await check(running.signal)
    if (this.running !== running) return
    this.running = undefined
    if (updated) proven()
  }
}
