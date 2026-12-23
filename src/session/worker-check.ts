import type { Attempt } from './attempt'
import { HaltReason, Phase, Remedy, type State } from './state'

/**
 * Asks whether an update removed the file of a Worker that a boot needs. It ends with `signal`, and
 * never rejects.
 */
export type CheckWorkers = (signal: AbortSignal) => Promise<boolean>

/**
 * Whether a proven update may add a reload to what `attempt` ended in. The check does not say that a
 * missing Worker caused the failure. It proves that another build is live and that the server no
 * longer has a file every start needs. The failure keeps its message and its own way out, which can
 * still work: the browser may have that file in its cache.
 *
 * Once a shell worked every Worker had loaded. A damaged or cleared workspace needs another remedy.
 */
export function mayOfferUpdate(
  { pinned, missedScript, shellStarted }: Attempt,
  { phase, haltReason, remedy = Remedy.Retry }: State,
): boolean {
  if (pinned || missedScript || shellStarted) return false
  if (phase === Phase.Closed) return haltReason === HaltReason.InitExited
  return phase === Phase.Failed && remedy === Remedy.Retry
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
