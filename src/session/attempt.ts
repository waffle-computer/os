import {
  OwnerLossReason,
  RuntimeAvailabilityState,
  type OwnerLoss,
  type PowerAction,
  type Runtime,
  type RuntimeAvailability,
  type RuntimeFileError,
  type RuntimeOptions,
} from '@waffle-os/runtime'

export function aborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
}

export type PageClaim = Exclude<
  RuntimeAvailability,
  { state: typeof RuntimeAvailabilityState.Free }
>

export interface RuntimeFactory {
  /** Forward kernel snapshots unchanged. One owner's Held and Unavailable snapshots share
   * the same released function. Each new claim has a different one. */
  runtimeAvailability(): RuntimeAvailability
  createRuntime(options: RuntimeOptions): Runtime
}

const PAGE_BUSY = 'An earlier runtime still owns this page.'

/**
 * One boot, retry or reset of the session. Its object identity is the generation token: callbacks
 * bound to an attempt act only while it is the session's current one. A close aborts its signal.
 * The running lock outlives that cancellation until the kernel releases this attempt's claim.
 */
export class Attempt {
  private readonly controller = new AbortController()
  private held?: Runtime
  private ending = false
  private parkEnded = false
  private disposal?: Promise<void>
  private releaseTask?: Promise<void>
  private claim?: PageClaim
  private releaseNotice?: AbortController
  private loss?: OwnerLoss
  private failures: unknown[] = []
  private power?: PowerAction
  private powerCause?: string
  private reachedReady = false
  private unlock?: () => void
  private causeKnown = false
  /**
   * The last file of its own that the runtime could not load. The next shell that fails with `EIO`
   * takes it. A Worker that stops waiting first leaves it behind, so it can, very rarely, be wrong.
   */
  fileError?: RuntimeFileError
  /** A shell started, so the runtime has every file that shells need. */
  shellStarted = false
  /** A terminal showed a prompt, whatever init said about its program. */
  prompted = false

  constructor(
    private initial = false,
    readonly offlineReset = false,
    /** It may only run the version that was there before a reset. */
    readonly pinned = false,
  ) {}

  /** Its failure has a cause of its own: it named a file, or the start was given up. */
  explain(): void {
    this.causeKnown = true
  }

  get explained(): boolean {
    return this.causeKnown
  }

  /** Anything says that a shell worked. Init can lose the page before it reports one. */
  get shellWorked(): boolean {
    return this.shellStarted || this.prompted
  }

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

  /** Capture the claim in the same turn, even if construction started cleanup and threw.
   * The running grant then belongs to that owner's release, independent of this attempt's signal.
   */
  create(factory: RuntimeFactory, options: RuntimeOptions): Runtime {
    if (factory.runtimeAvailability().state !== RuntimeAvailabilityState.Free)
      throw new Error(PAGE_BUSY)
    this.signal.throwIfAborted()
    try {
      this.held = factory.createRuntime(options)
    } finally {
      const owner = factory.runtimeAvailability()
      if (owner.state !== RuntimeAvailabilityState.Free) this.bindClaim(owner)
    }
    if (this.claim?.state !== RuntimeAvailabilityState.Held)
      throw new Error('The new runtime did not claim this page.')
    return this.held
  }

  private bindClaim(owner: PageClaim): void {
    const { unlock } = this
    this.claim = owner
    this.unlock = undefined
    void owner.released().then(() => {
      if (unlock) void this.step(unlock)
      this.releaseNotice?.abort()
    })
  }

  /** Share the grant's single release notification. A different owner has its own wait. */
  released(owner: PageClaim, signal: AbortSignal): Promise<void> {
    if (owner.released !== this.claim?.released) return owner.released(signal)
    this.releaseNotice ??= new AbortController()
    return aborted(AbortSignal.any([this.releaseNotice.signal, signal]))
  }

  /** Whether this attempt still owns the page claim currently reported by the kernel. */
  owns(owner: RuntimeAvailability): boolean {
    return owner.state !== RuntimeAvailabilityState.Free && owner.released === this.claim?.released
  }

  /** Only this boot's live runtime can admit guest work. */
  current(owner: RuntimeAvailability): boolean {
    if (this.ending || this.disposal || this.signal.aborted || !this.held) return false
    if (!this.claim || owner.state !== RuntimeAvailabilityState.Held) return false
    return owner.released === this.claim.released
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
    if (!runtime || this.disposal || this.loss) return false
    const { ownershipLost, state } = runtime.filesystem
    return !ownershipLost && !(state.parked ?? false)
  }

  /**
   * Claim this boot's one power action. Init acts on the first request it gets, so the first claim
   * stands: false means another request already owns how the boot ends. A forced stop that ends the
   * boot completes the claimed action. `reason` says what went wrong, if that is why it ends.
   */
  claimPower(action: PowerAction, reason?: string): boolean {
    if (this.power) return false
    this.power = action
    this.powerCause = reason
    return true
  }

  get powerReason(): string | undefined {
    return this.powerCause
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

  /** Presence and Session can both retire a leader. Neither retries a failed physical stop. */
  dispose(): Promise<void> {
    this.disposal ??= Promise.resolve().then(() => this.held?.dispose())
    return this.disposal
  }

  /** A grant without a claim (including a cancelled start) is ours to release directly. */
  release(): Promise<void> {
    this.ending = true
    this.releaseTask ??= this.step(() => this.dispose()).then(() =>
      this.step(() => this.unlock?.()),
    )
    return this.releaseTask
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
