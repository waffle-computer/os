import { OwnerLossReason, type OwnerLoss, type PowerAction, type Runtime } from '@waffle-os/runtime'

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
  private parkEnded = false
  private disposal?: Promise<void>
  private loss?: OwnerLoss
  private failures: unknown[] = []
  private power?: PowerAction
  private reachedReady = false
  private unlock?: () => void

  constructor(private initial = false) {}

  get mayInitializeHome(): boolean {
    return this.initial && !this.signal.aborted && !this.ending && !this.loss
  }

  /** A wait for an earlier writer rules out fresh-home creation even after storage opens. */
  markStorageWait(): void {
    this.initial = false
  }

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
   * Claim this boot's one power action. Init acts on the first request it gets, so the first claim
   * stands: false means another request already owns how the boot ends. A forced stop that ends the
   * boot completes the claimed action.
   */
  claimPower(action: PowerAction): boolean {
    if (this.power) return false
    this.power = action
    return true
  }

  get requestedPower(): PowerAction | undefined {
    return this.power
  }

  /** The lock also protects a partial boot, even if runtime creation throws. */
  holdStorage(unlock: () => void): void {
    this.unlock = unlock
  }

  markRan(): void {
    this.reachedReady = true
  }

  /** The boot reached Ready, so programs ran on its storage. */
  get ran(): boolean {
    return this.reachedReady
  }

  /** Stop offering the runtime to new work; `release` disposes it. */
  retire(): void {
    this.ending = true
  }

  /**
   * Run one step of ending the attempt. It never rejects, so the steps after it always run: a
   * step that throws is undefined here, and its error is kept for the one caller that settles the
   * attempt (`takeFailures`).
   */
  async step<T>(run: () => T): Promise<Awaited<T> | undefined> {
    try {
      return await run()
    } catch (error) {
      this.failures.push(error)
      return undefined
    }
  }

  /** Dispose the runtime, once, as a step; every caller waits for the same disposal. */
  release(): Promise<void> {
    this.ending = true
    this.disposal ??= this.step(() => this.held?.dispose()).then(() =>
      this.step(() => this.unlock?.()),
    )
    return this.disposal
  }

  /**
   * A close saw the runtime park. Its held disk waits end only with its disposal, failing with
   * ECANCELED; a flush among them was cut short by the park, which already committed the disk.
   */
  releaseParked(): void {
    this.parkEnded = true
    void this.release()
  }

  /** A park ended the runtime while a close let it go: a flush it cancelled was skipped. */
  get endedByPark(): boolean {
    return this.parkEnded
  }

  /** What its steps threw, in order, taken once by the caller that settles the attempt. */
  takeFailures(): readonly unknown[] {
    const { failures } = this
    this.failures = []
    return failures
  }

  /** Another tab wrote the workspace: presence goes on to recover through the loss. */
  get superseded(): boolean {
    return this.loss?.reason === OwnerLossReason.Superseded
  }

  /**
   * Whether the loss leaves this page unable to run the workspace again: its storage was cleared,
   * or its kernel Worker was lost before the system ran. The second is how Chromium shows a page
   * from before a clear that nobody told of it, since its new Workers get other Web Locks.
   */
  get needsNewPage(): boolean {
    const reason = this.loss?.reason
    return reason === OwnerLossReason.StorageLost || (reason === OwnerLossReason.Fault && !this.ran)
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
