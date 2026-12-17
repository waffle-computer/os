import type { OwnerLoss, Runtime } from '@waffle-os/runtime'

/**
 * One boot, retry or reset of the session. Its object identity is the generation token: callbacks
 * bound to an attempt act only while it is the session's current one. A close aborts its signal,
 * and everything the attempt owns ends with it — its runtime, that runtime's park, and any storage
 * loss the runtime reports, so nothing it leaves behind reaches a later attempt.
 */
export class Attempt {
  private readonly controller = new AbortController()
  private held?: Runtime
  private ending = false
  private retired = false
  private disposal?: Promise<void>
  private loss?: OwnerLoss

  get signal(): AbortSignal {
    return this.controller.signal
  }

  abort(): void {
    this.controller.abort()
  }

  adopt(runtime: Runtime): void {
    this.held = runtime
  }

  /** The runtime new work may use; none once the attempt began to let it go. */
  get runtime(): Runtime | undefined {
    return this.ending ? undefined : this.held
  }

  get parked(): boolean {
    return this.runtime?.filesystem.state.parked ?? false
  }

  /**
   * Whether a flush can still reach the disk, read when a close decides to save. A parked runtime
   * already committed what its park saved, a lost one has no disk, and one being let go has
   * neither.
   */
  get canSave(): boolean {
    const { runtime } = this
    if (!runtime || this.loss) return false
    const { ownershipLost, state } = runtime.filesystem
    return !ownershipLost && !(state.parked ?? false)
  }

  /**
   * Stop offering the runtime to new work; `release` disposes it. True only the first time, so
   * one caller settles the disposal and a later close does not report it again.
   */
  retire(): boolean {
    this.ending = true
    if (this.retired) return false
    this.retired = true
    return true
  }

  /**
   * Dispose the runtime, once. A parked runtime's held disk waits end only here, failing with
   * ECANCELED, so a close calls this as soon as it sees the park.
   */
  release(): Promise<void> {
    this.ending = true
    this.disposal ??= this.held?.dispose() ?? Promise.resolve()
    return this.disposal
  }

  recordLoss(loss: OwnerLoss): void {
    this.loss ??= loss
  }

  takeLoss(): OwnerLoss | undefined {
    const { loss } = this
    this.loss = undefined
    return loss
  }
}
