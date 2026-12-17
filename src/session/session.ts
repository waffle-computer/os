import {
  BootOutcomeKind,
  PowerAction,
  type BootedSystem,
  type BootOutcome,
  type LazyPathRegistration,
  type OwnerLoss,
  OwnerLossReason,
  type Runtime,
  type RuntimeOptions,
  type RuntimeStartupStage,
  type RuntimeSupport,
  type SharedFilesystemState,
  VfsError,
  type WorkspaceReleaseRequest,
} from '@waffle-os/runtime'
import type { WorkspacesApi } from '@waffle-os/runtime/workspaces'
import { Announcer } from './announcer'
import { Attempt } from './attempt'
import { bootImage } from './boot'
import { BOOT_CRITICAL_FAMILIES, type Image, type Manifest } from './catalog'
import { PreviewDemos } from './demos'
import {
  type CheckpointResult,
  type HostCommandDelegate,
  type StatusSnapshot,
} from './host-commands'
import { HostControlServer, LifecycleEvent, type InitLifecycleEvent } from './host-control'
import { registerCatalogLazyPaths, specForCommittedUnits } from './lazy-paths'
import type { Confirmation } from './ownership'
import { Provisioner } from './provision'
import {
  BUSY_POLICY,
  Consent,
  HaltReason,
  Phase,
  Refusal,
  TakeoverStatus,
  WORKSPACE_BUSY,
  type State,
} from './state'
import {
  checkSupport,
  describe,
  endsWait,
  failure as failedFields,
  lossFailure,
  OPFS,
  RELOAD_GRACE_MS,
  replaceHome,
  startupWait,
  StorageCode,
  storageInfo,
  WORKSPACE,
} from './storage'
import { TerminalIo, type OutputSink, type TerminalGeometry } from './terminal-io'
import { openWaylandRuntime, type WaylandRuntimePort } from './wayland'

export interface Platform {
  image: Image
  createRuntime(options: RuntimeOptions): Runtime
  probeRuntimeSupport(): Promise<RuntimeSupport>
  requestTakeover: WorkspacesApi['requestTakeover']
  eraseCorrupt: WorkspacesApi['eraseCorrupt']
}

export interface HostConfirmationPort {
  confirmReset(signal: AbortSignal): Promise<boolean>
  confirmClean(paths: readonly string[], signal: AbortSignal): Promise<boolean>
}

export interface ManagedTerminalPort {
  readonly tty: string
  readonly generation: number
  readonly io: TerminalIo
  close(): Promise<void>
}

const INIT_EXECUTABLE = '/sbin/init'
const CONSOLE_TTY = '/dev/console'
const RELEASE_SHUTDOWN_TIMEOUT_MS = 1_000
const RELEASE_FORCE_CAP_MS = 1_500
const POWER_SHUTDOWN_TIMEOUT_MS = 2_000
const POWER_FORCE_BUFFER_MS = 800
const BUSY_MESSAGE = '/home/user is held by another tab'
const HANDOFF_RETRY_MESSAGE =
  'A closing tab or worker still holds Waffle OS storage. Retrying once.'
const OWNERSHIP_LOST_MESSAGE = 'Workspace ownership was lost. Session paused.'
const ERASING_MESSAGE = 'Erasing the damaged workspace.'
const ERASED_MESSAGE = 'Erased the damaged workspace.'
const ERASE_FAILED_MESSAGE = 'The damaged workspace was not erased.'
const SUPERSEDED_MESSAGE = 'Waffle OS ran in another tab; restarted from its saved disk.'

const REFUSAL_MESSAGE = {
  [Refusal.Unresponsive]: 'The other tab did not respond. Close it or retry.',
  [Refusal.FlushFailed]: 'The other tab could not save. Retry there first.',
  [Refusal.Declined]: 'The other tab declined. Release or power off there, then press r to retry.',
} as const

interface TrackedTerminal {
  readonly key: string
  readonly tty: string
  readonly generation: number
  readonly primary: boolean
  readonly boot: BootedSystem
  readonly hostControl: HostControlServer
  readonly io: TerminalIo
  handshakeDone: boolean
  callerClosed: boolean
  closed: boolean
  drainPromise?: Promise<void>
  onExited?: () => void
  onFailed?: (error: string) => void
}

function terminalKey(tty: string, generation: number): string {
  return `${tty}#${generation}`
}

function notifySafely(fn: (() => void) | undefined): void {
  if (!fn) return
  try {
    fn()
  } catch {
    // Isolate UI reporter failures so terminal retirement always completes.
  }
}

const ProcessExitKind = {
  Exited: 'exited',
  Signaled: 'signaled',
} as const

function formatInitExit(
  outcome: Extract<BootOutcome, { readonly kind: typeof BootOutcomeKind.INIT_EXITED }>,
): string {
  const { exit } = outcome
  if (exit.kind === ProcessExitKind.Exited) return `exit code ${exit.code}`
  if (exit.kind === ProcessExitKind.Signaled) return `signal ${exit.code}`
  return `status ${exit.status}`
}

function haltReasonForOutcome(outcome: BootOutcome): HaltReason {
  if (outcome.kind === BootOutcomeKind.INIT_EXITED) return HaltReason.InitExited
  if (outcome.kind === BootOutcomeKind.STOPPED) return HaltReason.Stopped
  if (outcome.action === PowerAction.Reboot) return HaltReason.Reboot
  if (outcome.action === PowerAction.Halt) return HaltReason.Halt
  return HaltReason.PowerOff
}

function messageForOutcome(outcome: BootOutcome): string | undefined {
  if (outcome.kind === BootOutcomeKind.INIT_EXITED) {
    return `Kernel panic: init exited (${formatInitExit(outcome)})`
  }
  return undefined
}

interface CloseOptions {
  readonly flush: boolean
  readonly teardown: () => Promise<void>
  readonly haltReason: HaltReason
  readonly message?: string
  readonly preserveSaveError?: boolean
  /**
   * The session did not choose this close: a storage loss reported before it settles decides the
   * end state instead. A close the user asked for stays closed and shows the loss.
   */
  readonly yieldsToLoss?: boolean
}

function ignore(): void {}

interface ClosingSave {
  readonly flushed: boolean
  readonly saved: CheckpointResult
}

const SKIPPED_SAVE: ClosingSave = { flushed: false, saved: { ok: true } }

function joined(first?: string, second?: string): string | undefined {
  if (!first) return second
  return second ? `${first} ${second}` : first
}

/**
 * One page's session. Its public operations are single-flight:
 * - a close (`close`, or a guest exit) or `releaseWorkspace` owns `closing`, set before any abort
 *   or state change. It aborts the current attempt, then waits for the transition under way.
 *   Another close or release meanwhile returns the same promise;
 * - a start (`open`, `takeOver`, `eraseWorkspace`, a retry) or `resetHome` owns `transition`, set
 *   before the state it starts in is shown. A start or reset meanwhile returns the one in flight;
 * - an open during a close does not open: it settles with the close, and the caller opens again.
 * `onChange` hears of each state only once the operation publishing it yields (`Announcer`).
 */
export class Session {
  private readonly primaryIo = new TerminalIo()
  private readonly terminals = new Map<string, TrackedTerminal>()
  private readonly terminalDrains = new Set<Promise<void>>()
  private nextBootId = 1
  /** The boot, retry or reset under way or last run; it owns the runtime and any loss it reports. */
  private attempt = new Attempt()
  private booted?: BootedSystem
  private image?: Provisioner
  private lazyRegistration?: LazyPathRegistration
  private hostControl?: HostControlServer
  private demos = new PreviewDemos()
  private waylandPort?: Awaited<ReturnType<typeof openWaylandRuntime>>
  private waylandPending?: Promise<WaylandRuntimePort>
  private waiting = new AbortController()
  private slot = Promise.resolve()
  private transition?: Promise<void>
  private closing?: Promise<void>
  private saving: Promise<CheckpointResult> = Promise.resolve({ ok: true })
  private snapshot: State = { phase: Phase.Closed }
  private ownerTeardown = false
  private readonly announcer = new Announcer((state) => this.onChange?.(state))
  /** The user closed the session: nothing boots again on its own until the next start. */
  private stopped = false

  onSaveError?: (message: string) => void
  onOutputError?: (error: unknown) => void
  onChange?: (state: State) => void
  onStopping?: () => Promise<void>
  onReleaseRequested?: () => void
  onPrimaryExited?: () => void
  confirmations?: HostConfirmationPort

  constructor(private readonly platform: Platform) {}

  get state(): State {
    return this.snapshot
  }

  private get runtime(): Runtime | undefined {
    return this.attempt.runtime
  }

  get attached(): boolean {
    return this.primaryIo.attached
  }

  get geometry(): TerminalGeometry {
    return this.primaryIo.geometry
  }

  set output(sink: OutputSink | undefined) {
    this.primaryIo.output = sink
  }

  get output(): OutputSink | undefined {
    return this.primaryIo.output
  }

  resize(cols: number, rows: number): void {
    this.primaryIo.resize(cols, rows)
  }

  writeInput(bytes: Uint8Array): Promise<void> {
    return this.primaryIo.send(bytes)
  }

  /** Commit `state` now; `onChange` hears of it once the operation publishing it yields. */
  private publish(state: State): void {
    this.snapshot = state
    this.announcer.announce(state)
  }

  private update(fields: Partial<State>): void {
    this.publish({ ...this.state, ...fields })
  }

  open(): Promise<void> {
    return this.start((attempt) => this.boot(attempt, false))
  }

  takeOver(): Promise<void> {
    if (this.state.phase !== Phase.Busy) return Promise.resolve()
    return this.start((attempt) => this.boot(attempt, true))
  }

  /** Erase a workspace that failed with CORRUPT_DISK, then boot an empty one. */
  eraseWorkspace(): Promise<void> {
    const { phase, code } = this.state
    if (phase !== Phase.Failed || code !== StorageCode.CorruptDisk) return Promise.resolve()
    return this.start((attempt) => this.eraseAndBoot(attempt))
  }

  private start(action: (attempt: Attempt) => Promise<void>, message?: string): Promise<void> {
    if (this.closing || this.transition || this.runtime) {
      return this.closing ?? this.transition ?? Promise.resolve()
    }
    const attempt = this.renew()
    this.ownerTeardown = false
    this.stopped = false
    return this.begin(Phase.Booting, () => action(attempt), message)
  }

  /**
   * Begin the next attempt; the previous one's runtime is already gone. Install it before
   * publishing the state it starts in, so a close that state prompts ends it. One begun while a
   * close is under way starts aborted.
   */
  private renew(): Attempt {
    this.attempt.abort()
    this.attempt = new Attempt()
    if (this.closing) this.attempt.abort()
    return this.attempt
  }

  private async eraseAndBoot(attempt: Attempt): Promise<void> {
    const { signal } = attempt
    // A close in the same turn as the request erases nothing.
    if (signal.aborted) return
    this.update({ message: ERASING_MESSAGE })
    try {
      await this.platform.eraseCorrupt(WORKSPACE)
    } catch (error) {
      if (signal.aborted) return
      const fields = failedFields(error)
      this.publish({
        phase: Phase.Failed,
        ...fields,
        message: `${ERASE_FAILED_MESSAGE} ${fields.message}`,
      })
      return
    }
    if (signal.aborted) return
    await this.boot(attempt, false, undefined, ERASED_MESSAGE)
  }

  private begin(phase: Phase, action: () => Promise<void>, message?: string): Promise<void> {
    const pending = Promise.resolve()
      .then(action)
      .finally(() => {
        this.transition = undefined
      })
    this.transition = pending
    this.publish(message ? { phase, message } : { phase })
    return pending
  }

  private async requestRelease(signal: AbortSignal): Promise<boolean> {
    const result = await this.platform.requestTakeover(WORKSPACE, { signal })
    if (result.status !== TakeoverStatus.Busy) return true
    if (!signal.aborted) {
      this.publish({ phase: Phase.Busy, message: REFUSAL_MESSAGE[result.reason] })
    }
    return false
  }

  private createCommandDelegate(): HostCommandDelegate {
    return {
      status: () => this.status(),
      listPrograms: () => this.listPrograms(),
      installProgram: (name, signal) => this.installProgram(name, signal),
      cleanImages: (confirm, signal) => this.cleanImages(confirm, signal),
      checkpoint: () => this.checkpoint(),
      confirmReset: (signal) => this.confirmations?.confirmReset(signal) ?? Promise.resolve(false),
      confirmClean: (paths, signal) =>
        this.confirmations?.confirmClean(paths, signal) ?? Promise.resolve(false),
      triggerReset: () => {
        void this.resetHome()
      },
    }
  }

  private async boot(
    attempt: Attempt,
    takeover: boolean,
    pinned?: Manifest,
    message?: string,
    retryHandoff = true,
  ): Promise<void> {
    const { signal } = attempt
    try {
      signal.throwIfAborted()
      checkSupport(await this.platform.probeRuntimeSupport())
      signal.throwIfAborted()
      if (takeover && !(await this.requestRelease(signal))) return
      if (signal.aborted) return

      const runtime = this.create(attempt)
      const { record, held, storage } = await bootImage(
        runtime,
        this.platform.image,
        signal,
        pinned,
      )
      if (signal.aborted) return

      this.waiting = new AbortController()
      this.demos = new PreviewDemos()
      this.image = new Provisioner(
        runtime.filesystem,
        this.platform.image,
        record,
        held,
        (work) => this.exclusive(work),
        (error) => void this.stop(error.message),
        (committed) => {
          this.lazyRegistration?.markMaterialized(specForCommittedUnits(committed))
        },
      )

      const bootUnits = this.platform.image.units.filter((unit) =>
        BOOT_CRITICAL_FAMILIES.includes(unit.family),
      )
      await this.image.installBootUnits(bootUnits, signal)
      signal.throwIfAborted()

      this.lazyRegistration = await registerCatalogLazyPaths(
        runtime.filesystem,
        this.image,
        this.demos,
        signal,
      )
      signal.throwIfAborted()

      const wayland = await openWaylandRuntime(runtime, signal)
      this.waylandPort = wayland
      this.waylandPending = Promise.resolve(wayland)
      const graphics = await wayland.graphics().catch(() => undefined)
      signal.throwIfAborted()

      const bound: { boot?: BootedSystem; hostControl?: HostControlServer } = {}
      const hostControl = await this.bindHostControl(runtime, bound, signal)
      signal.throwIfAborted()

      const boot = await runtime.boot(INIT_EXECUTABLE, {
        console: this.primaryIo.geometry,
        ...(graphics ? { graphics } : {}),
      })
      bound.boot = boot
      this.booted = boot
      this.primaryIo.onError = (error) => notifySafely(() => this.onOutputError?.(error))
      this.primaryIo.attach(boot.console)
      const consoleReady = await boot.console.ready
      signal.throwIfAborted()
      const primaryEntry: TrackedTerminal = {
        key: terminalKey(CONSOLE_TTY, consoleReady.generation),
        tty: CONSOLE_TTY,
        generation: consoleReady.generation,
        primary: true,
        boot,
        hostControl,
        io: this.primaryIo,
        handshakeDone: true,
        callerClosed: false,
        closed: false,
        onExited: () => this.onPrimaryExited?.(),
      }
      this.primaryIo.onError = (error) => this.handleTerminalOutputError(primaryEntry, error)
      this.terminals.set(primaryEntry.key, primaryEntry)
      hostControl.setBootContext({
        initImageGeneration: boot.initImageGeneration,
        consoleTty: CONSOLE_TTY,
        consoleGeneration: consoleReady.generation,
      })

      void boot.result.then(
        (outcome) => this.onBootResult(runtime, boot, outcome),
        (error) => this.onBootCrash(runtime, boot, error),
      )

      const bootId = this.nextBootId++
      this.publish({
        phase: Phase.Ready,
        bootId,
        backend: runtime.filesystem.vfs.storage,
        storage,
        message,
        parked: runtime.filesystem.state.parked ?? false,
      })
      if (!pinned && !signal.aborted) this.image.start()
    } catch (error) {
      const retry = retryHandoff
        ? (next: Attempt) => this.boot(next, false, pinned, message, false)
        : undefined
      await this.bootFailed(error, attempt, retry)
    }
  }

  private async bindHostControl(
    runtime: Runtime,
    bound: { boot?: BootedSystem; hostControl?: HostControlServer },
    signal: AbortSignal,
  ): Promise<HostControlServer> {
    const onLifecycleEvent = (event: InitLifecycleEvent) => {
      if (!bound.boot || !bound.hostControl) return
      this.handleLifecycleEvent(bound.boot, bound.hostControl, event)
    }
    const onLifecycleDisconnected = () => {
      if (!bound.boot || !bound.hostControl) return
      this.handleLifecycleDisconnected(bound.boot, bound.hostControl)
    }
    const hostControl = await HostControlServer.bind(
      runtime,
      { commands: this.createCommandDelegate(), onLifecycleEvent, onLifecycleDisconnected },
      signal,
    )
    bound.hostControl = hostControl
    this.hostControl = hostControl
    return hostControl
  }

  private create(attempt: Attempt): Runtime {
    const { signal } = attempt
    const runtime: Runtime = this.platform.createRuntime({
      preparedReceipts: this.platform.image.units.map((unit) => unit.receipt),
      onStartupStage: (stage, detail) => this.startupStage(attempt, stage, detail),
      filesystem: {
        name: WORKSPACE,
        storage: OPFS,
        onBusy: BUSY_POLICY,
        onStateChange: (state) => this.filesystemChanged(attempt, state),
      },
      workspaceOwnership: {
        reloadGraceMs: RELOAD_GRACE_MS,
        signal,
        onReleaseRequest: (request) => this.handleReleaseRequest(attempt, request),
      },
    })
    runtime.filesystem.onOwnershipLost = (loss) => this.lose(attempt, loss)
    attempt.adopt(runtime)
    return runtime
  }

  private filesystemChanged(
    attempt: Attempt,
    { error, parked = false }: SharedFilesystemState,
  ): void {
    const { runtime } = attempt
    if (attempt !== this.attempt || !runtime) return
    // Only disposal ends a parked runtime's held disk waits, and the park already saved the disk.
    if (parked && this.closing) {
      attempt.releaseParked()
      return
    }
    if (attempt.signal.aborted || this.closing || this.state.releasing) return
    // The loss handler that follows owns what the session shows.
    if (runtime.filesystem.ownershipLost) return
    if (error) {
      this.update({ message: describe(error) })
      return
    }
    if (this.state.phase === Phase.Ready && (this.state.parked ?? false) !== parked)
      this.update({ parked })
  }

  /**
   * The runtime lost its storage. A successor that wrote the workspace while this page was parked
   * means a reboot from what it saved; any other loss is a failure to show. The loss stays with
   * its attempt: whatever ends that attempt settles it.
   */
  private lose(attempt: Attempt, loss: OwnerLoss): void {
    if (attempt !== this.attempt) return
    attempt.recordLoss(loss)
    // A close or disposal under way settles the loss once the runtime is gone.
    if (this.closing || !attempt.runtime) return
    void this.runClose({
      flush: false,
      haltReason: HaltReason.Stopped,
      yieldsToLoss: true,
      teardown: () => this.abandonGuest(),
    })
  }

  /**
   * What letting the attempt's runtime go left to report: a loss, or else a failed disposal. Only
   * the caller that settles the attempt takes it, so neither is reported twice.
   */
  private outcome(attempt: Attempt): { readonly loss?: OwnerLoss; readonly failure?: string } {
    const loss = attempt.takeLoss()
    const failed = attempt.takeFailure()
    if (loss || !failed) return { loss }
    return { failure: `Could not close the workspace. ${describe(failed.error)}` }
  }

  private afterLoss({ reason, message }: OwnerLoss): void {
    if (reason !== OwnerLossReason.Superseded) {
      this.publish({ phase: Phase.Failed, ...lossFailure({ reason, message }) })
      return
    }
    this.publish({
      phase: Phase.Closed,
      haltReason: HaltReason.Superseded,
      message: SUPERSEDED_MESSAGE,
      synced: false,
    })
    // A loss that a failed boot or reset settles reboots once that transition ends, unless the
    // user closed the session meanwhile, even from the state just shown.
    void Promise.resolve(this.transition)
      .catch(ignore)
      .then(() => {
        if (this.stopped) return
        void this.start(
          (attempt) => this.boot(attempt, false, undefined, SUPERSEDED_MESSAGE),
          SUPERSEDED_MESSAGE,
        )
      })
  }

  // The runtime reports `opening` from inside createRuntime, and no stage after `ready` or `failed`.
  private startupStage(attempt: Attempt, stage: RuntimeStartupStage, detail: unknown): void {
    if (attempt !== this.attempt || attempt.signal.aborted || this.state.phase !== Phase.Booting)
      return
    const wait = startupWait(stage, detail)
    if (wait) {
      this.update(wait)
      return
    }
    if (this.state.wait && endsWait(stage)) this.update({ wait: undefined, message: undefined })
  }

  private async bootFailed(
    error: unknown,
    attempt: Attempt,
    retry?: (next: Attempt) => Promise<void>,
  ): Promise<void> {
    this.hostControl?.failBootContext(error)
    await this.booted?.forceStop().catch(() => {})
    await this.drainAllTerminals()
    await this.dispose()
    // A close that aborted the attempt settles what its disposal left.
    if (attempt.signal.aborted) return
    // Requests held at a gate fail before the runtime reports why; the reason decides.
    const { loss, failure: disposeFailure } = this.outcome(attempt)
    if (loss) {
      this.afterLoss(loss)
      return
    }
    const fields = failedFields(error)
    // A teardown that failed is reported with the boot error, even a busy one.
    if (disposeFailure) {
      this.publish({
        phase: Phase.Failed,
        ...fields,
        message: `${fields.message} ${disposeFailure}`,
      })
      return
    }
    if (error instanceof VfsError && error.code === WORKSPACE_BUSY) {
      this.publish({ phase: Phase.Busy, message: BUSY_MESSAGE })
      return
    }
    if (retry && fields.code === StorageCode.HandoffTimeout) {
      // The retry's attempt exists before Booting shows, so a close it prompts stops the retry.
      const next = this.renew()
      this.publish({ phase: Phase.Booting, message: HANDOFF_RETRY_MESSAGE })
      await retry(next)
      return
    }
    this.publish({ phase: Phase.Failed, ...fields })
  }

  private handleReleaseRequest(
    attempt: Attempt,
    { signal }: WorkspaceReleaseRequest,
  ): Promise<(typeof Consent)[keyof typeof Consent]> {
    const current = attempt === this.attempt && attempt.runtime
    if (!current || signal.aborted || this.closing || this.state.releasing) {
      return Promise.resolve(Consent.Decline)
    }
    // Live PID 1 / shell sessions NEVER auto-release; show deliberate host consent bar in Tab A.
    if (this.booted && this.state.phase === Phase.Ready) {
      this.onReleaseRequested?.()
      return Promise.resolve(Consent.Decline)
    }
    return Promise.resolve(Consent.Decline)
  }

  async releaseWorkspace(): Promise<void> {
    if (this.closing) return this.closing
    if (!this.runtime || this.state.phase !== Phase.Ready) return
    this.ownerTeardown = true
    this.closing = Promise.resolve().then(async () => {
      await this.transition
      const stopFailure = await this.stopForRelease()
      // The attempt current now: a transition that ended meanwhile may have replaced it.
      const { attempt } = this
      // Decided now: the runtime may have parked, lost its disk or been let go meanwhile.
      const { flushed, saved } = await this.closingSave(attempt, !stopFailure && attempt.canSave)
      await this.dispose()
      this.closing = undefined
      const { loss, failure } = this.outcome(attempt)
      if (loss) {
        this.publish({
          phase: Phase.Closed,
          haltReason: HaltReason.Stopped,
          message: loss.message,
          synced: false,
        })
        return
      }
      this.publishReleased(flushed, saved, joined(stopFailure, failure))
    })
    this.waiting.abort()
    const { attempt } = this
    attempt.abort()
    if (attempt.parked) attempt.releaseParked()
    // Shown once the release owns the close, so a close this state prompts joins it.
    this.update({ releasing: true })
    return this.closing
  }

  /**
   * A close's flush. One that a park cut short, by letting the runtime go, was skipped rather
   * than failed: the park already committed the disk.
   */
  private async closingSave(attempt: Attempt, flush: boolean): Promise<ClosingSave> {
    if (!flush) return SKIPPED_SAVE
    const saved = await this.save()
    if (saved.ok || !attempt.endedByPark) return { flushed: true, saved }
    return SKIPPED_SAVE
  }

  /** What stopped the guest from shutting down before release, if anything did. */
  private async stopForRelease(): Promise<string | undefined> {
    try {
      await this.shutdownGuest(
        PowerAction.PowerOff,
        RELEASE_SHUTDOWN_TIMEOUT_MS,
        RELEASE_FORCE_CAP_MS,
        true,
      )
      return undefined
    } catch (error) {
      return describe(error).trim() || 'Could not stop guest before release.'
    }
  }

  /**
   * A release that let go cleanly is Released, `synced` only when its own flush saved the disk.
   * A parked runtime's last held writes end unsaved, so its release is not synced.
   */
  private publishReleased(flushed: boolean, saved: CheckpointResult, failure?: string): void {
    if (!saved.ok) {
      this.publish({
        phase: Phase.Closed,
        haltReason: HaltReason.Stopped,
        message: saved.error,
        saveError: saved.error,
        synced: false,
      })
      return
    }
    if (failure) {
      this.publish({
        phase: Phase.Closed,
        haltReason: HaltReason.Stopped,
        message: failure,
        synced: false,
      })
      return
    }
    this.publish({ phase: Phase.Closed, haltReason: HaltReason.Released, synced: flushed })
  }

  private onBootResult(runtime: Runtime, boot: BootedSystem, outcome: BootOutcome): void {
    if (this.runtime !== runtime || this.booted !== boot || this.ownerTeardown || this.closing) {
      return
    }
    const reason = haltReasonForOutcome(outcome)
    const message = messageForOutcome(outcome)
    void this.finishGuestExit(reason, message)
  }

  private onBootCrash(runtime: Runtime, boot: BootedSystem, error: unknown): void {
    if (this.runtime !== runtime || this.booted !== boot || this.ownerTeardown || this.closing) {
      return
    }
    void this.finishGuestExit(HaltReason.InitExited, `Kernel panic: ${describe(error)}`)
  }

  private finishGuestExit(haltReason: HaltReason, message?: string): Promise<void> {
    return this.runClose({
      flush: true,
      haltReason,
      message,
      yieldsToLoss: true,
      teardown: () => this.joinHostResources(),
    })
  }

  private trackDrain(task: Promise<void>): Promise<void> {
    const tracked = task.catch(() => {})
    this.terminalDrains.add(tracked)
    void tracked.finally(() => {
      this.terminalDrains.delete(tracked)
    })
    return tracked
  }

  private async drainAllTerminals(): Promise<void> {
    for (const entry of Array.from(this.terminals.values())) {
      entry.closed = true
      this.terminals.delete(entry.key)
      void this.trackDrain(entry.io.closeAndDrain())
    }
    void this.trackDrain(this.primaryIo.closeAndDrain())
    while (this.terminalDrains.size > 0) {
      await Promise.all(Array.from(this.terminalDrains))
    }
  }

  private finishTerminalDrain(boot: BootedSystem, entry: TrackedTerminal, failure?: string): void {
    entry.drainPromise = this.trackDrain(
      entry.io.closeAndDrain().finally(() => {
        if (this.booted !== boot || entry.callerClosed) return
        if (failure !== undefined) notifySafely(() => entry.onFailed?.(failure))
        notifySafely(entry.onExited)
      }),
    )
  }

  private handleLifecycleEvent(
    boot: BootedSystem,
    hostControl: HostControlServer,
    event: InitLifecycleEvent,
  ): void {
    if (this.booted !== boot || this.hostControl !== hostControl) return
    const key = terminalKey(event.tty, event.generation)
    const entry = this.terminals.get(key)
    if (!entry) return
    if (event.event === LifecycleEvent.TtyStarted) {
      entry.handshakeDone = true
      if (entry.callerClosed) void this.closeTrackedTerminal(entry)
      return
    }
    entry.handshakeDone = true
    entry.closed = true
    this.terminals.delete(key)
    const failure = event.event === LifecycleEvent.TtyFailed ? event.error : undefined
    this.finishTerminalDrain(boot, entry, failure)
  }

  private handleLifecycleDisconnected(boot: BootedSystem, hostControl: HostControlServer): void {
    if (this.booted !== boot || this.hostControl !== hostControl) return
    for (const entry of Array.from(this.terminals.values())) {
      if (entry.handshakeDone || entry.closed) continue
      entry.handshakeDone = true
      entry.closed = true
      this.terminals.delete(entry.key)
      this.finishTerminalDrain(boot, entry, 'Init lifecycle channel disconnected.')
    }
  }

  private handleTerminalOutputError(entry: TrackedTerminal, error: unknown): void {
    if (entry.primary) {
      notifySafely(() => this.onOutputError?.(error))
    } else if (!entry.callerClosed) {
      notifySafely(() => entry.onFailed?.(describe(error)))
    }
    if (entry.closed) return
    entry.closed = true
    this.terminals.delete(entry.key)
    entry.drainPromise = this.trackDrain(
      entry.io
        .closeImmediate()
        .then(async () => {
          if (entry.hostControl.lifecycleAvailable) {
            await entry.hostControl.sendCloseTty(entry.tty, entry.generation)
          }
        })
        .finally(() => {
          if (this.booted === entry.boot && !entry.callerClosed) {
            notifySafely(entry.onExited)
          }
        }),
    )
  }

  private closeTrackedTerminal(entry: TrackedTerminal): Promise<void> {
    entry.callerClosed = true
    if (entry.closed) return entry.drainPromise ?? Promise.resolve()
    if (!entry.handshakeDone && entry.hostControl.lifecycleAvailable) {
      return Promise.resolve()
    }
    entry.closed = true
    this.terminals.delete(entry.key)
    entry.drainPromise = this.trackDrain(
      entry.io.closeAndDrain().then(async () => {
        if (entry.hostControl.lifecycleAvailable) {
          await entry.hostControl.sendCloseTty(entry.tty, entry.generation)
        }
      }),
    )
    return entry.drainPromise
  }

  private canAdmitExtraTerminal(boot: BootedSystem, hostControl: HostControlServer): boolean {
    return (
      this.booted === boot &&
      this.hostControl === hostControl &&
      hostControl.lifecycleAvailable &&
      !this.closing &&
      !this.state.releasing &&
      this.state.phase === Phase.Ready
    )
  }

  async openExtraTerminal(
    geometry: TerminalGeometry,
    callbacks: {
      readonly output: OutputSink
      readonly onExited: () => void
      readonly onFailed?: (error: string) => void
    },
  ): Promise<ManagedTerminalPort | null> {
    const boot = this.booted
    const hostControl = this.hostControl
    if (!boot || !hostControl || !this.canAdmitExtraTerminal(boot, hostControl)) {
      return null
    }

    const tty = boot.openTerminal(geometry)
    let ready: { readonly slavePath: string; readonly generation: number }
    try {
      ready = await tty.ready
    } catch {
      tty.close()
      return null
    }
    if (!this.canAdmitExtraTerminal(boot, hostControl)) {
      tty.close()
      return null
    }
    const io = new TerminalIo(geometry)
    io.output = callbacks.output
    const key = terminalKey(ready.slavePath, ready.generation)
    const entry: TrackedTerminal = {
      key,
      tty: ready.slavePath,
      generation: ready.generation,
      primary: false,
      boot,
      hostControl,
      io,
      handshakeDone: false,
      callerClosed: false,
      closed: false,
      onExited: callbacks.onExited,
      onFailed: callbacks.onFailed,
    }
    io.onError = (error) => this.handleTerminalOutputError(entry, error)
    io.attach(tty)
    this.terminals.set(key, entry)
    const sent = await hostControl.sendOpenTty(ready.slavePath, ready.generation)
    if (!sent || entry.closed || !this.canAdmitExtraTerminal(boot, hostControl)) {
      entry.callerClosed = true
      entry.closed = true
      this.terminals.delete(key)
      await this.trackDrain(
        io.closeAndDrain().then(async () => {
          if (sent && hostControl.lifecycleAvailable) {
            await hostControl.sendCloseTty(ready.slavePath, ready.generation)
          }
        }),
      )
      return null
    }
    return {
      tty: ready.slavePath,
      generation: ready.generation,
      io,
      close: () => this.closeTrackedTerminal(entry),
    }
  }

  async requestPowerAction(
    mode: PowerAction,
    timeoutMs = POWER_SHUTDOWN_TIMEOUT_MS,
  ): Promise<void> {
    const boot = this.booted
    if (!boot || this.closing) return
    const sent = await this.hostControl?.sendShutdown(mode, timeoutMs)
    if (!sent) {
      await boot.forceStop().catch(() => {})
      return
    }
    const timer = setTimeout(() => {
      if (this.booted === boot) void boot.forceStop().catch(() => {})
    }, timeoutMs + POWER_FORCE_BUFFER_MS)
    try {
      await boot.result.catch(() => {})
    } finally {
      clearTimeout(timer)
    }
  }

  async checkpoint(): Promise<CheckpointResult> {
    const { phase, releasing } = this.state
    if (releasing || this.closing || !this.runtime || phase !== Phase.Ready) {
      return { ok: false, error: 'Session unavailable.' }
    }
    const result = await this.save()
    if (result.ok && !this.state.releasing && !this.closing && this.state.phase === Phase.Ready) {
      this.image?.resume()
    }
    return result
  }

  private save(): Promise<CheckpointResult> {
    const runtime = this.runtime
    if (!runtime) return Promise.resolve({ ok: false, error: 'Session unavailable.' })
    this.saving = this.saving.then(async (): Promise<CheckpointResult> => {
      if (runtime.filesystem.ownershipLost) {
        return { ok: false, error: OWNERSHIP_LOST_MESSAGE }
      }
      const isLive = () =>
        this.runtime === runtime &&
        this.state.phase === Phase.Ready &&
        !this.state.releasing &&
        !this.closing
      try {
        await runtime.filesystem.flush()
        if (isLive()) this.update({ saveError: undefined })
        return { ok: true }
      } catch (error) {
        const saveError = `Could not save. ${describe(error)}`
        if (isLive()) {
          this.update({ saveError })
          this.onSaveError?.(saveError)
        }
        return { ok: false, error: saveError }
      }
    })
    return this.saving
  }

  openWayland(): Promise<WaylandRuntimePort> {
    if (this.waylandPending) return this.waylandPending
    const runtime = this.runtime
    if (!runtime || this.closing || this.state.releasing || this.state.phase !== Phase.Ready) {
      return Promise.reject(new Error('Session unavailable.'))
    }
    const { signal } = this.attempt
    const opening = openWaylandRuntime(runtime, signal).then(
      async (port) => {
        if (this.runtime !== runtime || signal.aborted || this.closing) {
          await port.close()
          throw new Error('Session closed while opening Wayland runtime.')
        }
        this.waylandPort = port
        return port
      },
      (error) => {
        if (this.waylandPending === opening) this.waylandPending = undefined
        throw error
      },
    )
    this.waylandPending = opening
    return opening
  }

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.slot.then(work)
    this.slot = result.then(
      () => {},
      () => {},
    )
    return result
  }

  listPrograms() {
    return this.image?.list() ?? []
  }

  async status(geometry = this.primaryIo.geometry): Promise<StatusSnapshot> {
    const storage = await storageInfo(globalThis.navigator?.storage)
    return {
      ...geometry,
      backend: this.state.backend!,
      ...this.requireOpen().status(),
      storage,
    }
  }

  async installProgram(name: string, callerSignal?: AbortSignal): Promise<void> {
    const image = this.requireOpen()
    const signal = callerSignal
      ? AbortSignal.any([this.waiting.signal, callerSignal])
      : this.waiting.signal
    await image.install(name, signal)
  }

  async cleanImages(confirm: Confirmation, callerSignal?: AbortSignal): Promise<boolean> {
    const image = this.requireOpen()
    const before = image.held.length
    if (before === 0) return true
    const signal = callerSignal
      ? AbortSignal.any([this.waiting.signal, callerSignal])
      : this.waiting.signal
    let declined = false
    await image.cleanup(signal, async (paths) => {
      const ok = await confirm(paths)
      if (!ok) declined = true
      return ok
    })
    return !declined
  }

  private requireOpen(): Provisioner {
    const { phase, releasing } = this.state
    if (!this.image || releasing || this.closing || phase !== Phase.Ready) {
      throw new Error('Session unavailable.')
    }
    return this.image
  }

  private async stopBootedSystem(
    boot: BootedSystem,
    mode: PowerAction,
    timeoutMs: number,
    forceCapMs: number,
    strict: boolean,
  ): Promise<void> {
    const sent = await this.hostControl?.sendShutdown(mode, timeoutMs)
    if (!sent) {
      if (!strict) {
        await boot.forceStop().catch(() => {})
        return
      }
      await boot.forceStop()
      await boot.result
      return
    }
    const forceFailed = Promise.withResolvers<never>()
    void forceFailed.promise.catch(() => {})
    const timer = setTimeout(() => {
      void boot.forceStop().catch((error) => {
        forceFailed.reject(error)
      })
    }, forceCapMs)
    try {
      const retirement = strict
        ? Promise.race([boot.result, forceFailed.promise])
        : Promise.race([boot.result.catch(() => {}), forceFailed.promise.catch(() => {})])
      await retirement
    } finally {
      clearTimeout(timer)
    }
  }

  private async shutdownGuest(
    mode: PowerAction,
    timeoutMs: number,
    forceCapMs: number,
    strict = false,
  ): Promise<void> {
    const boot = this.booted
    await this.joinHostResources(
      boot ? () => this.stopBootedSystem(boot, mode, timeoutMs, forceCapMs, strict) : undefined,
      strict,
    )
    if (this.booted === boot) this.booted = undefined
  }

  private async joinHostResources(stopBoot?: () => Promise<void>, strict = false): Promise<void> {
    this.waiting.abort()
    const provision = this.image?.stop()
    await this.onStopping?.()
    let stopFailed = false
    let stopError: unknown
    if (stopBoot) {
      try {
        await stopBoot()
      } catch (error) {
        stopFailed = true
        stopError = error
      }
    }
    await this.drainAllTerminals()
    await provision
    await this.slot
    await this.saving.catch(() => {})
    if (strict && stopFailed) throw stopError
  }

  resetHome(): Promise<void> {
    if (this.closing) return this.closing
    if (this.transition) return this.transition
    const { phase, releasing, resetFailed } = this.state
    if (!this.runtime || releasing) return Promise.resolve()
    if (phase !== Phase.Ready && !resetFailed) return Promise.resolve()
    const { attempt, runtime } = this
    this.ownerTeardown = true
    const resetting = this.begin(Phase.Resetting, () => this.reset(attempt, runtime))
    this.waiting.abort()
    return resetting
  }

  private async reset(attempt: Attempt, runtime: Runtime): Promise<void> {
    const { signal } = attempt
    try {
      await this.shutdownGuest(
        PowerAction.Reboot,
        RELEASE_SHUTDOWN_TIMEOUT_MS,
        RELEASE_FORCE_CAP_MS,
        true,
      )
    } catch (error) {
      await this.letGo(attempt, `Could not stop guest before reset. ${describe(error)}`)
      return
    }
    if (signal.aborted) return
    const record = this.image!.record
    try {
      await replaceHome(runtime.filesystem, signal, record)
    } catch (error) {
      if (signal.aborted) return
      this.publish({
        phase: Phase.Failed,
        resetFailed: true,
        message: `Home may be partially removed. ${describe(error)} Confirm reset to retry.`,
      })
      return
    }
    if (!(await this.letGo(attempt))) return
    // The reboot's attempt exists before Booting shows, so a close it prompts stops the reboot.
    const next = this.renew()
    this.ownerTeardown = false
    this.publish({ phase: Phase.Booting })
    await this.boot(next, false, record, 'Home reset.')
  }

  /**
   * Let a reset's runtime go. A loss met meanwhile decides what follows; otherwise `failure` or a
   * failed disposal is shown. True when the reset may boot again.
   */
  private async letGo(attempt: Attempt, failure?: string): Promise<boolean> {
    await this.dispose()
    if (attempt.signal.aborted) return false
    const { loss, failure: disposeFailure } = this.outcome(attempt)
    if (loss) {
      this.afterLoss(loss)
      return false
    }
    const message = joined(failure, disposeFailure)
    if (!message) return true
    this.publish({ phase: Phase.Failed, message })
    return false
  }

  /** Close on request; a reboot the session had yet to start on its own stays undone. */
  close(): Promise<void> {
    this.stopped = true
    return this.stop()
  }

  /** Close on request, or with `reason` when the session failed. */
  private stop(reason?: string): Promise<void> {
    if (this.state.phase === Phase.Closed) return this.closing ?? Promise.resolve()
    // A parked guest cannot reach its disk to shut down cleanly; the park already saved it.
    const graceful = !reason && !this.attempt.parked
    const flush = graceful && !this.state.releasing && this.state.phase === Phase.Ready
    return this.runClose({
      flush,
      haltReason: HaltReason.PowerOff,
      message: reason,
      preserveSaveError: true,
      yieldsToLoss: reason !== undefined,
      teardown: graceful
        ? () =>
            this.shutdownGuest(
              PowerAction.PowerOff,
              POWER_SHUTDOWN_TIMEOUT_MS,
              POWER_SHUTDOWN_TIMEOUT_MS + POWER_FORCE_BUFFER_MS,
            )
        : () => this.abandonGuest(),
    })
  }

  /** Stop the guest without asking it: its storage is gone or the session failed. */
  private async abandonGuest(): Promise<void> {
    await this.joinHostResources()
    await this.booted?.forceStop().catch(() => {})
  }

  private runClose(options: CloseOptions): Promise<void> {
    if (this.closing) return this.closing
    this.ownerTeardown = true
    this.closing = Promise.resolve().then(async () => {
      await this.transition
      await options.teardown()
      // The attempt current now: a transition that ended meanwhile may have replaced it. Whether
      // to flush is decided now too: it may have parked, lost its disk or been let go.
      const { attempt } = this
      const { flushed, saved } = await this.closingSave(attempt, options.flush && attempt.canSave)
      await this.dispose()
      this.closing = undefined
      const { loss, failure } = this.outcome(attempt)
      // The user's close, even one that came during this close, stays closed and shows the loss.
      if (loss && options.yieldsToLoss && !this.stopped) {
        this.afterLoss(loss)
        return
      }
      this.publishClosed(options, flushed, saved, loss ? loss.message : failure)
    })
    this.waiting.abort()
    const { attempt } = this
    attempt.abort()
    if (attempt.parked) attempt.releaseParked()
    this.publish({ phase: Phase.Closed, closing: true, saveError: this.state.saveError })
    return this.closing
  }

  /**
   * `failure` is what disposal reported or the loss a requested close met; either means the disk
   * may not hold the session's last writes. A lost runtime's disposal rejects with the loss
   * itself, so the loss is shown in place of that rejection; whether the runtime let go of the
   * page is the next createRuntime's to say, through the page guard.
   */
  private publishClosed(
    options: CloseOptions,
    flushed: boolean,
    saved: CheckpointResult,
    failure: string | undefined,
  ): void {
    const priorError = !flushed && options.preserveSaveError ? this.state.saveError : undefined
    this.publish({
      phase: Phase.Closed,
      haltReason: options.haltReason,
      message: failure ?? options.message,
      synced: flushed && saved.ok && !failure,
      saveError: saved.ok ? priorError : saved.error,
    })
  }

  /** Let the attempt's runtime go; `outcome` reports what the disposal left. */
  private async dispose(): Promise<void> {
    const { attempt, hostControl, lazyRegistration, waylandPort, waylandPending } = this
    attempt.retire()
    this.booted = undefined
    this.image = undefined
    this.lazyRegistration = undefined
    this.hostControl = undefined
    this.demos = new PreviewDemos()
    this.waylandPort = undefined
    this.waylandPending = undefined
    this.primaryIo.onError = undefined
    this.terminals.clear()
    lazyRegistration?.dispose()
    await hostControl?.close().catch(() => {})
    if (waylandPort) {
      await waylandPort.close().catch(() => {})
    } else if (waylandPending) {
      const late = await waylandPending.catch(() => undefined)
      await late?.close().catch(() => {})
    }
    await attempt.release()
  }
}
