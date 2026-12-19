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
  VfsErrorCode,
} from '@waffle-os/runtime'
import {
  type joinWorkspace,
  type LeaderRuntime,
  type PresenceStartup,
  type PresenceState,
  type WorkspacesApi,
} from '@waffle-os/runtime/workspaces'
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
import { FailedLoad, SystemLoad, type ObserveLoad } from './load'
import type { Confirmation } from './ownership'
import { presenceFields } from './presence'
import { PresenceMembership } from './presence-membership'
import { Provisioner } from './provision'
import { type SiteData, StorageRepair } from './site-data'
import { BUSY_POLICY, HaltReason, Phase, Remedy, type State } from './state'
import {
  checkSupport,
  describe,
  endsWait,
  eraseFailure,
  type FailureFields,
  failure as failedFields,
  FILES_REMAIN,
  isOutdated,
  lossFailure,
  OPFS,
  replaceHome,
  sentences,
  repairFailure,
  startupWait,
  storageInfo,
  WORKSPACE,
} from './storage'
import type { ShellSignal, StartupOptions } from './shell-startup'
import { TerminalClosures } from './terminal-closures'
import { TerminalIo, type OutputSink, type TerminalGeometry } from './terminal-io'
import { openWaylandRuntime, type WaylandRuntimePort } from './wayland'

export interface Platform {
  image: Image
  createRuntime(options: RuntimeOptions): Runtime
  probeRuntimeSupport(): Promise<RuntimeSupport>
  eraseCorrupt: WorkspacesApi['eraseCorrupt']
  joinWorkspace: typeof joinWorkspace
  site: SiteData
}

export interface HostConfirmationPort {
  confirmReset(signal: AbortSignal): Promise<boolean>
  confirmClean(paths: readonly string[], signal: AbortSignal): Promise<boolean>
}

export interface ManagedTerminalPort {
  readonly tty: string
  readonly generation: number
  /** Takes input at once; `io.ready` says when the shell takes it. */
  readonly io: TerminalIo
  close(): Promise<void>
}

const INIT_EXECUTABLE = '/sbin/init'
const CONSOLE_TTY = '/dev/console'
const RESET_SHUTDOWN_TIMEOUT_MS = 1_000
const RESET_FORCE_CAP_MS = 1_500
const POWER_SHUTDOWN_TIMEOUT_MS = 2_000
/**
 * How long past the shutdown timeout the host waits before forcing PID 1 down. It must exceed what
 * init spends after its own SIGTERM grace, which is the `timeout_ms` the request carries: the
 * SIGKILL drain (`SIGKILL_DRAIN_MS`, 250 ms) and `sync(2)` before `reboot(2)` in `execute_shutdown`
 * (build-recipes `packages/init/src/pid1.rs`). Shorter, and the forced stop races a clean shutdown.
 */
const POWER_FORCE_BUFFER_MS = 800
/**
 * Storage errors that may be gone on the next start, so presence is joined once more for each. One
 * broken-storage error is not enough to clear anything: Chromium also gives it when a clear meets a
 * page that is choosing its storage directory, although the storage works.
 */
const RETRIED_ONCE: Partial<Record<VfsErrorCode, string>> = {
  [VfsErrorCode.StorageHandoffTimeout]:
    'A closing tab or worker still holds Waffle OS storage. Retrying once.',
  [VfsErrorCode.StorageRestartRequired]:
    "The browser's storage for this site did not work. Trying once more.",
}
const OWNERSHIP_LOST_MESSAGE = 'Workspace ownership was lost. Session paused.'
const ERASING_MESSAGE = 'Erasing the damaged workspace.'
const ERASED_MESSAGE = 'Erased the damaged workspace.'
const ERASE_FAILED_MESSAGE = 'The damaged workspace was not erased.'
const STARTING_FRESH_MESSAGE = 'Checking workspace storage.'
const ERASING_STORAGE_MESSAGE = 'Erasing the files and starting a fresh workspace.'
const RELOADING_MESSAGE = 'Loading the page again.'
const RESTART_MESSAGE = 'Waffle OS restarted here from the saved disk.'
const BOOT_FAILED = 'Waffle OS did not boot.'
const CLOSE_FAILED = 'Could not close the workspace.'
const SAVE_UNCONFIRMED = 'Could not confirm the final save. Waffle did not reload.'
const HALT_UNCONFIRMED = 'The system did not power off cleanly. Waffle did not reload.'

/** What one boot of this page's runtime does. */
interface BootPlan {
  readonly pinned?: Manifest
  readonly message?: string
  /** The errors of `RETRIED_ONCE` that this start already met. */
  readonly retried?: readonly VfsErrorCode[]
}

/** Phases a caller of `open()` waits for: the session leads, follows, failed or stopped. */
const SETTLED: readonly Phase[] = [Phase.Ready, Phase.Following, Phase.Failed, Phase.Closed]

/** What to show when a repair left the storage alone. Any other result needs only a new page. */
function refusal(repair: StorageRepair): FailureFields | undefined {
  return repair === StorageRepair.HoldsFiles ? FILES_REMAIN : undefined
}

function aborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
}

function ignore(): void {}

/** Only failures to start the shell carry a second argument. */
type TerminalFailureHandler = (message: string, startup?: { readonly errno?: number }) => void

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
  onFailed?: TerminalFailureHandler
}

function terminalKey(tty: string, generation: number): string {
  return `${tty}#${generation}`
}

function notifySafely(fn: (() => void) | undefined): void {
  if (!fn) return
  try {
    fn()
  } catch {
    // Isolate UI reporter failures so terminal retirement and later saves always complete.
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

function haltReasonForAction(action: PowerAction): HaltReason {
  if (action === PowerAction.Reboot) return HaltReason.Reboot
  if (action === PowerAction.Halt) return HaltReason.Halt
  return HaltReason.PowerOff
}

/** A forced stop that ends a power action the user requested completes that action. */
function haltReasonForOutcome(outcome: BootOutcome, requested?: PowerAction): HaltReason {
  if (outcome.kind === BootOutcomeKind.INIT_EXITED) return HaltReason.InitExited
  if (outcome.kind !== BootOutcomeKind.STOPPED) return haltReasonForAction(outcome.action)
  return requested ? haltReasonForAction(requested) : HaltReason.Stopped
}

function messageForOutcome(outcome: BootOutcome): string | undefined {
  if (outcome.kind === BootOutcomeKind.INIT_EXITED) {
    return `Kernel panic: init exited (${formatInitExit(outcome)})`
  }
  return undefined
}

interface Update {
  readonly bootId: number
  readonly attempt: Attempt
  readonly membership: PresenceMembership
  readonly done: Promise<void>
  cancelled: boolean
  confirmed: boolean
}

interface CloseOptions {
  readonly update?: Update
  readonly flush: boolean
  readonly teardown: () => Promise<BootOutcome | undefined | void>
  readonly haltReason: HaltReason
  readonly message?: string
  readonly preserveSaveError?: boolean
  /**
   * The session did not choose this close: a storage loss reported before it settles decides the
   * end state instead. A close the user asked for stays closed and shows the loss.
   */
  readonly yieldsToLoss?: boolean
}

interface ClosingSave {
  readonly flushed: boolean
  readonly saved: CheckpointResult
}

const SKIPPED_SAVE: ClosingSave = { flushed: false, saved: { ok: true } }

/**
 * One page's session. Its public operations are single-flight:
 * - a close (`close`, or a guest exit) owns `closing`, set before any abort or state change. It
 *   aborts the current attempt, then waits for the transition under way. Another close meanwhile
 *   returns the same promise;
 * - a start (`open`, `eraseWorkspace`, `startFresh`, `eraseStorage`, a retry) or `resetHome` owns
 *   `transition`, set before the state it starts in is shown and cleared before the settled state
 *   that ends it is announced. A start or reset meanwhile returns the one in flight;
 * - an open during a close does not open: it settles with the close, and the caller opens again.
 * `onChange` hears of each state only once the operation publishing it yields (`Announcer`).
 */
export class Session {
  private readonly startup: StartupOptions = { parked: () => this.attempt.parked }
  private readonly primaryIo = new TerminalIo(undefined, this.startup)
  private readonly terminals = new Map<string, TrackedTerminal>()
  private readonly terminalClosures = new TerminalClosures()
  private readonly terminalDrains = new Set<Promise<void>>()
  private nextBootId = 1
  /** The boot under way or last run; it owns the runtime and any loss that runtime reports. */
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
  private updating?: Update
  private saving: Promise<CheckpointResult> = Promise.resolve({ ok: true })
  private snapshot: State = { phase: Phase.Closed }
  private ownerTeardown = false
  private readonly announcer = new Announcer((state) => this.onChange?.(state))
  /** This page's part in the workspace's presence; boots it starts run within it. */
  private membership?: PresenceMembership
  /** A failed boot's end state, shown once presence ends rather than going on. */
  private failed?: State
  /** What the presence's next start boots; after it, starts boot from disk with `restart`. */
  private plan?: BootPlan
  /** The message the next presence-driven boot shows, after following another tab or losing ownership. */
  private restart?: string
  /** A plan to join presence with again once the current one ends, for a handoff retry. */
  private retry?: BootPlan
  /** A superseded loss may still join presence again, once, when its presence ends. */
  private recovering = false
  /** The user closed the session: nothing joins presence again until the next start. */
  private stopped = false
  /** This page cannot run the workspace again: only a new page can, so every start loads one. */
  private outdated = false
  /** This page ran or followed a system, so it may be from before a clear that nobody told it of. */
  private lived = false
  /** Two starts in a row found the site's storage broken, the second right after the first. */
  private brokenTwice = false
  /** The boot under way inside a presence start; closing waits for it. */
  private leading?: Promise<unknown>
  private settling?: PromiseWithResolvers<void>
  private resetting?: Promise<void>

  onSaveError?: (message: string) => void
  onOutputError?: (error: unknown) => void
  onChange?: (state: State) => void
  onStopping?: () => Promise<void>
  onPrimaryExited?: () => void
  confirmations?: HostConfirmationPort
  observeLoad?: ObserveLoad

  constructor(
    private readonly platform: Platform,
    /** Reads, upgrades and seeds the workspace image for a boot; tests stand in for it. */
    private readonly prepareImage: typeof bootImage = bootImage,
  ) {}

  get state(): State {
    return this.snapshot
  }

  private get runtime(): Runtime | undefined {
    return this.attempt.runtime
  }

  get attached(): boolean {
    return this.primaryIo.attached
  }

  /** Whether the console's shell takes input. Each boot's console settles its own `ready`. */
  get console(): ShellSignal {
    return this.primaryIo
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

  writeReply(bytes: Uint8Array): Promise<void> {
    return this.primaryIo.reply(bytes)
  }

  /**
   * Commit `state` now; `onChange` hears of it once the operation publishing it yields. A settled
   * state ends the start or reset in flight, so their markers clear before it is announced: an
   * operation its listener begins runs instead of joining the one that just ended.
   */
  private publish(state: State): void {
    this.snapshot = state
    if (state.phase === Phase.Ready || state.phase === Phase.Following) this.lived = true
    const settles = !state.closing && SETTLED.includes(state.phase)
    if (settles) {
      this.transition = undefined
      this.resetting = undefined
    }
    this.announcer.announce(state)
    if (!settles) return
    const settling = this.settling
    this.settling = undefined
    settling?.resolve()
  }

  private settled(): Promise<void> {
    this.settling ??= Promise.withResolvers<void>()
    return this.settling.promise
  }

  private update(fields: Partial<State>): void {
    this.publish({ ...this.state, ...fields })
  }

  /** Join the workspace's presence: lead and boot, or follow the tab that leads. */
  open(): Promise<void> {
    if (!this.outdated) return this.start(() => this.join({}))
    const { message, code, remedy = Remedy.Retry } = this.state
    return this.startInNewPage(RELOADING_MESSAGE, { message, code, remedy })
  }

  /**
   * Reload after a clear. Two startup failures first check whether storage works or needs an
   * explicit decision about files that might still be there.
   */
  startFresh(): Promise<void> {
    const { phase, remedy, code, message } = this.state
    if (phase !== Phase.Failed || remedy !== Remedy.StartFresh) return Promise.resolve()
    if (code !== VfsErrorCode.StorageRestartRequired || !this.brokenTwice)
      return this.startInNewPage(STARTING_FRESH_MESSAGE, { message, code, remedy })
    const failed = { message, code, remedy }
    const repair = (signal: AbortSignal) =>
      this.platform.site.repairStorage(signal).then(refusal, repairFailure)
    return this.start(() => this.repairAndReload(repair, failed), STARTING_FRESH_MESSAGE)
  }

  /**
   * Delete the files that may remain in storage the browser cannot open, as the user chose, and
   * start an empty workspace in a new page. Settles only if that fails, with the reason.
   */
  eraseStorage(): Promise<void> {
    const { phase, remedy, code, message } = this.state
    if (phase !== Phase.Failed || remedy !== Remedy.EraseStorage) return Promise.resolve()
    const failed = { message, code, remedy }
    const erase = (signal: AbortSignal) =>
      this.platform.site.eraseStorage(signal).then(refusal, eraseFailure)
    return this.start(() => this.repairAndReload(erase, failed), ERASING_STORAGE_MESSAGE)
  }

  /** Erase a workspace that failed with CORRUPT_DISK, then boot an empty one. */
  eraseWorkspace(): Promise<void> {
    const { phase, code } = this.state
    if (phase !== Phase.Failed || code !== VfsErrorCode.CorruptDisk) return Promise.resolve()
    return this.start(() => this.eraseAndBoot())
  }

  /**
   * Begin a new attempt with `action`: join presence now, or after an erase. A membership whose
   * start failed is ending; the new attempt acts only once it has left.
   */
  private start(action: () => Promise<void> | void, message?: string): Promise<void> {
    const { membership } = this
    if (this.updating?.confirmed) return this.updating.done
    const stale = membership?.ended || this.state.phase === Phase.Failed ? membership : undefined
    if (this.closing || this.transition || this.runtime || (membership && !stale)) {
      return this.closing ?? this.settling?.promise ?? this.transition ?? Promise.resolve()
    }
    const attempt = this.renew()
    this.ownerTeardown = false
    this.stopped = false
    this.recovering = false
    this.restart = undefined
    this.retry = undefined
    this.failed = undefined
    this.membership = undefined
    const settled = this.settled()
    const transition = this.after(stale?.leave(), attempt, action).finally(() => {
      if (this.transition === transition) this.transition = undefined
    })
    this.transition = transition
    this.publish(message ? { phase: Phase.Booting, message } : { phase: Phase.Booting })
    return settled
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

  /** Run `action` once `ending` settled, unless a close or a newer attempt came first. */
  private async after(
    ending: Promise<void> | undefined,
    attempt: Attempt,
    action: () => Promise<void> | void,
  ): Promise<void> {
    await ending
    if (attempt === this.attempt && !attempt.signal.aborted) await action()
  }

  private join(plan: BootPlan): void {
    this.plan = plan
    try {
      this.membership = new PresenceMembership(this.platform.joinWorkspace, {
        lead: (membership, startup) => this.lead(membership, startup),
        changed: (membership, state) => this.presenceChanged(membership, state),
        ended: (membership, error) => this.presenceEnded(membership, error),
      })
    } catch (error) {
      this.plan = undefined
      this.publish({ phase: Phase.Failed, ...failedFields(error) })
    }
  }

  /** Leave the membership and wait for its presence to tear down, even one that already ended. */
  private async leaveMembership(strict = false): Promise<void> {
    const { membership } = this
    this.membership = undefined
    this.retry = undefined
    await membership?.leave(strict)
  }

  /**
   * Leave an ended membership, then join again. The transition in flight ends first: it may be the
   * reset that met the loss. A user's close, a close or start begun since, or a runtime or
   * membership that came meanwhile owns what follows instead.
   */
  private async rejoin(membership: PresenceMembership | undefined, plan: BootPlan): Promise<void> {
    const prior = this.transition
    await Promise.all([membership?.leave(), prior?.catch(ignore)])
    if (this.stopped || this.closing || this.transition || this.runtime) return
    if (this.membership !== membership) return
    this.join(plan)
  }

  /** Join again after a superseded loss, once per loss: a second ending is a failure. */
  private recover(membership: PresenceMembership | undefined): void {
    this.recovering = false
    void this.rejoin(membership, { message: RESTART_MESSAGE })
  }

  private belongs(membership: PresenceMembership): boolean {
    return membership === this.membership && !membership.signal.aborted
  }

  /** Presence found no leader: boot this page's runtime as the leader. */
  private async lead(
    membership: PresenceMembership,
    startup: PresenceStartup,
  ): Promise<LeaderRuntime> {
    // A successor's restart waits for the lost runtime's teardown; leaving presence ends the wait.
    // One wait is enough: a close that began since is the user's, and it leaves presence.
    if (this.closing) await Promise.race([this.closing, aborted(startup.signal)])
    startup.signal.throwIfAborted()
    if (this.closing || !this.belongs(membership)) throw new Error(BOOT_FAILED)
    const attempt = this.renew()
    this.ownerTeardown = false
    // Until it leads, the attempt ends when presence stops its start because another tab leads.
    const follow = () => attempt.abort()
    startup.signal.addEventListener('abort', follow, { once: true })
    // The plan stays until a boot reaches Ready: a start the page abandoned boots it again.
    const plan = this.plan ?? { message: this.restart }
    const booting = this.boot(attempt, plan, startup.onStartupStage, membership)
    this.leading = booting
    try {
      const runtime = await booting
      if (!runtime) throw new Error(BOOT_FAILED)
      return runtime
    } finally {
      startup.signal.removeEventListener('abort', follow)
      if (this.leading === booting) this.leading = undefined
    }
  }

  private presenceChanged(membership: PresenceMembership, state: PresenceState): void {
    if (!this.belongs(membership) || this.closing) return
    const fields = presenceFields(state)
    if (!fields) return
    // Presence went on after a failed start: the page hid mid-start, or another tab leads.
    this.failed = undefined
    if (fields.phase === Phase.Following) {
      // If this tab takes over, it boots from disk regardless of why the leader stopped.
      this.plan = undefined
      this.restart = RESTART_MESSAGE
      // Following is where a superseded loss's recovery ends; presence failing later is a failure.
      this.recovering = false
      this.publish(fields)
      return
    }
    if (fields.wait) {
      this.update(fields)
      return
    }
    // Looking for a leader again: a booting page keeps its own progress.
    if (this.state.phase !== Phase.Booting) this.publish(fields)
  }

  /**
   * Presence ended. A handoff retry joins again, a failed boot shows its failure now, a
   * superseded runtime's recovery joins again, and another error while following or leading is a
   * failure. Endings
   * the session caused itself were already shown; a close under way settles the rest.
   */
  private presenceEnded(membership: PresenceMembership, error: Error | undefined): void {
    if (!this.belongs(membership)) return
    if (error && isOutdated(error)) this.outdated = true
    if (this.closing) return
    const { failed, retry } = this
    this.failed = undefined
    this.retry = undefined
    if (retry) {
      void this.rejoin(membership, retry)
      return
    }
    if (failed) {
      if (error && isOutdated(error) && failed.remedy === Remedy.Reload) {
        this.pageOutdated(error)
        return
      }
      this.publish(failed)
      return
    }
    if (this.recovering && !this.runtime) {
      // A presence that gave up, such as when the boot that lost its storage failed first.
      this.recover(membership)
      return
    }
    this.presenceFailed(error)
  }

  /** Presence failed: a running session closes, and one on its way to a runtime fails. */
  private presenceFailed(error: Error | undefined): void {
    if (!error) return
    if (isOutdated(error)) {
      this.pageOutdated(error)
      return
    }
    const message = sentences(describe(error))
    const { phase, haltReason } = this.state
    if (phase === Phase.Ready) {
      void this.stop(message)
      return
    }
    const superseded = phase === Phase.Closed && haltReason === HaltReason.Superseded
    if (superseded || phase === Phase.Following || phase === Phase.Booting)
      this.publish({ phase: Phase.Failed, message, remedy: Remedy.Retry })
  }

  /**
   * The site's data was cleared while this page was open, as another page noticed. A page that
   * followed ran nothing, so it loads again by itself and goes on following. Any other says so.
   */
  private pageOutdated({ message }: Error): void {
    const loss = { reason: OwnerLossReason.StorageLost, message } as const
    const { phase, haltReason } = this.state
    if (phase === Phase.Ready) {
      this.attempt.recordLoss(loss)
      this.abandon()
      return
    }
    const failed = lossFailure(loss, false)
    if (phase === Phase.Following) {
      void this.startInNewPage(sentences(failed.message, RELOADING_MESSAGE), failed)
      return
    }
    const superseded = phase === Phase.Closed && haltReason === HaltReason.Superseded
    if (superseded || phase === Phase.Booting) this.publish({ phase: Phase.Failed, ...failed })
  }

  private async eraseAndBoot(): Promise<void> {
    const { signal } = this.attempt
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
    this.join({ message: ERASED_MESSAGE })
  }

  /** Show `message` and load the page again; `failed` is shown if this page stays. */
  private startInNewPage(message: string, failed: FailureFields): Promise<void> {
    return this.start(() => this.reload(failed), message)
  }

  private async reload(failed: FailureFields): Promise<void> {
    const { signal } = this.attempt
    if (signal.aborted) return
    try {
      await Promise.race([this.platform.site.reload(), aborted(signal)])
    } catch (error) {
      if (signal.aborted) return
      this.publish({ phase: Phase.Failed, ...failed, detail: describe(error) })
    }
  }

  /** Reload after the storage check or the explicit erase, unless the user needs to act. */
  private async repairAndReload(
    repair: (signal: AbortSignal) => Promise<FailureFields | undefined>,
    failed: FailureFields,
  ): Promise<void> {
    const { signal } = this.attempt
    if (signal.aborted) return
    const refused = await Promise.race([repair(signal), aborted(signal).then(() => undefined)])
    if (signal.aborted) return
    if (refused) {
      this.publish({ phase: Phase.Failed, ...refused })
      return
    }
    await this.reload(failed)
  }

  private begin(phase: Phase, action: () => Promise<void>): Promise<void> {
    const pending: Promise<void> = Promise.resolve()
      .then(action)
      .finally(() => {
        if (this.transition === pending) this.transition = undefined
      })
    this.transition = pending
    this.publish({ phase })
    return pending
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
    plan: BootPlan,
    observe: PresenceStartup['onStartupStage'],
    membership: PresenceMembership,
  ): Promise<Runtime | undefined> {
    const { pinned, message } = plan
    const { signal } = attempt
    try {
      signal.throwIfAborted()
      checkSupport(await this.platform.probeRuntimeSupport())
      signal.throwIfAborted()

      attempt.holdStorage(await this.platform.site.acquire(signal))
      if (
        signal.aborted ||
        attempt !== this.attempt ||
        !this.belongs(membership) ||
        membership.ended
      ) {
        await attempt.release()
        return undefined
      }
      const runtime = this.create(attempt, observe)
      const { record, held, storage } = await this.prepareImage(
        runtime,
        this.platform.image,
        signal,
        pinned,
      )
      // The runtime exists now: an abort goes through `bootFailed`, which disposes it.
      signal.throwIfAborted()

      this.waiting = new AbortController()
      this.waiting.signal.addEventListener('abort', () => this.terminalClosures.clear(), {
        once: true,
      })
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

      const wayland = await openWaylandRuntime(runtime, signal, this.observeLoad)
      this.waylandPort = wayland
      this.waylandPending = Promise.resolve(wayland)
      const graphics = await wayland.graphics().catch(() => undefined)
      signal.throwIfAborted()

      const bound: { boot?: BootedSystem; hostControl?: HostControlServer } = {}
      const hostControl = await this.bindHostControl(runtime, bound, signal)
      signal.throwIfAborted()

      const start = () =>
        runtime.boot(INIT_EXECUTABLE, {
          console: this.primaryIo.geometry,
          ...(graphics ? { graphics } : {}),
        })
      const boot = this.observeLoad
        ? await this.observeLoad(SystemLoad.Boot, start, signal)
        : await start()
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
      attempt.markRan()
      this.publish({
        phase: Phase.Ready,
        bootId,
        backend: runtime.filesystem.vfs.storage,
        storage,
        message,
        parked: runtime.filesystem.state.parked ?? false,
      })
      this.plan = undefined
      this.restart = undefined
      this.recovering = false
      if (!pinned && !signal.aborted) this.image.start()
      return runtime
    } catch (error) {
      // A grant or refusal can arrive after presence has already started its successor.
      if (attempt !== this.attempt) {
        await attempt.release()
        return undefined
      }
      await this.bootFailed(error, attempt, plan)
      return undefined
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

  private create(attempt: Attempt, observe: PresenceStartup['onStartupStage']): Runtime {
    const { signal } = attempt
    const runtime: Runtime = this.platform.createRuntime({
      preparedReceipts: this.platform.image.units.map((unit) => unit.receipt),
      onStartupStage: (stage, detail) => {
        this.startupStage(attempt, stage, detail)
        observe(stage, detail)
      },
      filesystem: {
        name: WORKSPACE,
        storage: OPFS,
        onBusy: BUSY_POLICY,
        onStateChange: (state) => this.filesystemChanged(attempt, state),
      },
      workspaceOwnership: { signal },
    })
    runtime.filesystem.onOwnershipLost = (loss) => this.lose(attempt, loss)
    attempt.adopt(runtime)
    return runtime
  }

  private filesystemChanged(attempt: Attempt, { parked = false }: SharedFilesystemState): void {
    const { runtime } = attempt
    if (attempt !== this.attempt || !runtime) return
    if (parked && this.updating) this.updating.cancelled = true
    for (const { io } of this.terminals.values()) io.parkedChanged()
    // Only disposal ends a parked runtime's held disk waits, and the park already saved the disk.
    if (parked && this.closing) {
      attempt.releaseParked()
      return
    }
    if (attempt.signal.aborted || this.closing) return
    // Only parking shows here. A failed startup also rejects `ready()`, so the boot reports it, or
    // boots again when the page hid meanwhile; a loss goes to the loss handler that follows.
    if (this.state.phase !== Phase.Ready || runtime.filesystem.ownershipLost) return
    if ((this.state.parked ?? false) !== parked) this.update({ parked })
  }

  /**
   * The runtime lost its storage. A successor that wrote the workspace while this page was parked
   * sends the page back through presence, which follows that tab or boots from what it saved; any
   * other loss is a failure to show. The loss stays with its attempt: whatever ends that attempt
   * settles it.
   */
  private lose(attempt: Attempt, loss: OwnerLoss): void {
    if (attempt !== this.attempt) return
    attempt.recordLoss(loss)
    // A close or disposal under way settles the loss once the runtime is gone, and a boot that
    // presence stopped because another tab leads is already being disposed.
    if (this.closing || !attempt.runtime || attempt.signal.aborted) return
    this.abandon()
  }

  /** Let the lost runtime go and show its loss. */
  private abandon(): void {
    void this.runClose({
      flush: false,
      haltReason: HaltReason.Stopped,
      yieldsToLoss: true,
      teardown: () => this.abandonGuest(),
    })
  }

  /**
   * What ending the attempt left to report: a loss, or else every step that failed. Only the
   * caller that settles the attempt takes it, so neither is reported twice.
   */
  private outcome(
    attempt: Attempt,
    original?: unknown,
  ): { readonly loss?: OwnerLoss; readonly failure?: string } {
    if (attempt.needsNewPage) this.outdated = true
    const loss = attempt.takeLoss()
    const all = attempt.takeFailures()
    const failures = original ? all.filter((error) => error !== original) : all
    if (loss || failures.length === 0) return { loss }
    return { failure: sentences(CLOSE_FAILED, ...failures.map(describe)) }
  }

  private afterLoss({ ran }: Attempt, { reason, message }: OwnerLoss): void {
    if (reason !== OwnerLossReason.Superseded) {
      const failed = lossFailure({ reason, message }, ran)
      this.publish({ phase: Phase.Failed, ...failed })
      // Such a start runs nothing, so a new page takes over by itself. That page has not lived yet:
      // if its own start fails the same way, it says so instead of loading again and again.
      if (reason === OwnerLossReason.Fault && !ran && this.lived)
        void this.startInNewPage(RELOADING_MESSAGE, failed)
      return
    }
    this.restart = RESTART_MESSAGE
    this.recovering = true
    this.publish({
      phase: Phase.Closed,
      haltReason: HaltReason.Superseded,
      synced: false,
    })
    // Presence went on while the runtime was torn down: show where it is now. One that already
    // ended is left, then joined again. A close the state prompted ended both.
    const { membership } = this
    if (this.stopped) return
    if (membership && !membership.ended) {
      this.presenceChanged(membership, membership.state)
      return
    }
    this.recover(membership)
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

  private async bootFailed(cause: unknown, attempt: Attempt, plan: BootPlan): Promise<void> {
    const load = cause instanceof FailedLoad ? cause : undefined
    const error = load ? load.error : cause
    this.hostControl?.failBootContext(error)
    await this.booted?.forceStop().catch(() => {})
    await this.drainAllTerminals()
    await this.dispose()
    // A close, a newer attempt or another tab leading ended the attempt and owns what follows.
    if (attempt.signal.aborted) return
    const verified = load && (await load.verified)
    if (attempt.signal.aborted || this.attempt !== attempt) return
    // Requests held at a gate fail before the runtime reports why; the reason decides.
    const { loss, failure: disposeFailure } = this.outcome(attempt, load?.error)
    if (loss) {
      this.afterLoss(attempt, loss)
      return
    }
    const fields = failedFields(error)
    const { retried = [] } = plan
    const { code } = fields
    const again = code && !retried.includes(code) ? RETRIED_ONCE[code] : undefined
    if (code && again && !disposeFailure) {
      // The failed start ends this presence; the retry joins a fresh one (presenceEnded).
      this.retry = { ...plan, retried: retried.concat(code) }
      this.publish({ phase: Phase.Booting, message: again })
      return
    }
    this.brokenTwice = retried.includes(VfsErrorCode.StorageRestartRequired)
    // Presence decides when this shows: once it ends, unless it goes on because the page hid
    // mid-start or another tab leads.
    const message = sentences(fields.message, disposeFailure)
    const remedy = verified && !code && !plan.pinned ? Remedy.Reload : fields.remedy
    this.failed = { phase: Phase.Failed, ...fields, message, remedy }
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

  private onBootResult(runtime: Runtime, boot: BootedSystem, outcome: BootOutcome): void {
    if (this.runtime !== runtime || this.booted !== boot || this.ownerTeardown || this.closing) {
      return
    }
    const reason = haltReasonForOutcome(outcome, this.attempt.requestedPower)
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

  private watchTerminalClose(entry: TrackedTerminal): void {
    if (entry.primary || entry.closed || entry.callerClosed) return
    if (!this.canAdmitExtraTerminal(entry.boot, entry.hostControl)) return
    this.terminalClosures.start(entry.key)
  }

  private async masterClosed(entry: TrackedTerminal): Promise<void> {
    if (this.booted !== entry.boot || this.hostControl !== entry.hostControl) return
    this.terminalClosures.drained(entry.key)
    if (!entry.hostControl.lifecycleAvailable) return
    await entry.hostControl.sendCloseTty(entry.tty, entry.generation)
  }

  private finishTerminalDrain(
    boot: BootedSystem,
    entry: TrackedTerminal,
    failure?: { readonly error: string; readonly errno?: number },
  ): void {
    entry.drainPromise = this.trackDrain(
      entry.io.closeAndDrain().finally(() => {
        if (this.booted !== boot || this.hostControl !== entry.hostControl) return
        this.terminalClosures.drained(entry.key)
        if (entry.callerClosed) return
        if (failure) notifySafely(() => entry.onFailed?.(failure.error, failure))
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
    if (event.event === LifecycleEvent.TtyStarted) {
      if (!entry) return
      entry.handshakeDone = true
      if (entry.callerClosed) void this.closeTrackedTerminal(entry)
      return
    }
    if (entry) this.watchTerminalClose(entry)
    this.terminalClosures.exited(key)
    if (!entry) return
    entry.handshakeDone = true
    entry.closed = true
    this.terminals.delete(key)
    const failure = event.event === LifecycleEvent.TtyFailed ? event : undefined
    this.finishTerminalDrain(boot, entry, failure)
  }

  private handleLifecycleDisconnected(boot: BootedSystem, hostControl: HostControlServer): void {
    if (this.booted !== boot || this.hostControl !== hostControl) return
    this.terminalClosures.clear()
    const reason = this.terminalOpenError
    for (const entry of Array.from(this.terminals.values())) {
      if (entry.handshakeDone || entry.closed) continue
      entry.handshakeDone = true
      entry.closed = true
      this.terminals.delete(entry.key)
      this.finishTerminalDrain(boot, entry, reason ? { error: reason } : undefined)
    }
  }

  private handleTerminalOutputError(entry: TrackedTerminal, error: unknown): void {
    this.watchTerminalClose(entry)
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
        .then(() => this.masterClosed(entry))
        .finally(() => {
          if (this.booted === entry.boot && !entry.callerClosed) {
            notifySafely(entry.onExited)
          }
        }),
    )
  }

  private closeTrackedTerminal(entry: TrackedTerminal): Promise<void> {
    this.watchTerminalClose(entry)
    entry.callerClosed = true
    if (entry.closed) return entry.drainPromise ?? Promise.resolve()
    if (!entry.handshakeDone && entry.hostControl.lifecycleAvailable) {
      entry.io.stopInput()
      return Promise.resolve()
    }
    entry.closed = true
    this.terminals.delete(entry.key)
    entry.drainPromise = this.trackDrain(
      entry.io.closeAndDrain().then(() => this.masterClosed(entry)),
    )
    return entry.drainPromise
  }

  /** Init stops accepting terminal requests before the guest finishes powering down. */
  get canRequestTerminal(): boolean {
    return (
      this.booted !== undefined &&
      this.hostControl !== undefined &&
      this.attempt.requestedPower === undefined &&
      !this.closing &&
      this.state.phase === Phase.Ready
    )
  }

  get terminalOpenError(): string | undefined {
    if (!this.canRequestTerminal || this.hostControl?.lifecycleAvailable) return undefined
    return 'Init lifecycle channel disconnected.'
  }

  private canAdmitExtraTerminal(boot: BootedSystem, hostControl: HostControlServer): boolean {
    return (
      this.booted === boot &&
      this.hostControl === hostControl &&
      hostControl.lifecycleAvailable &&
      this.canRequestTerminal
    )
  }

  async openExtraTerminal(
    geometry: TerminalGeometry,
    callbacks: {
      readonly output: OutputSink
      readonly onExited: () => void
      readonly onFailed?: TerminalFailureHandler
      readonly cancelled?: () => boolean
    },
  ): Promise<ManagedTerminalPort | null> {
    const boot = this.booted
    const hostControl = this.hostControl
    if (!boot || !hostControl) return null
    const canOpen = () => this.canAdmitExtraTerminal(boot, hostControl)
    const opened = await this.terminalClosures.open(boot, geometry, canOpen, callbacks.cancelled)
    if (!opened) return null
    const { tty, ready } = opened
    if (!canOpen()) {
      tty.close()
      return null
    }
    const io = new TerminalIo(geometry, this.startup)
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
    if (!sent || entry.closed || !canOpen()) {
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

  /**
   * Ask init to power off, halt or reboot, and stop it by force if it hangs. The boot's first
   * request decides; a later one waits for that boot to end. It never sends or stops anything: init
   * closes its channel before its last `sync(2)`, which a forced stop then would cut short.
   */
  async requestPowerAction(
    mode: PowerAction,
    timeoutMs = POWER_SHUTDOWN_TIMEOUT_MS,
  ): Promise<void> {
    const boot = this.booted
    if (!boot || this.closing) return
    // Claimed first: the guest may stop by force, on either path below, before init completes it.
    if (!this.attempt.claimPower(mode)) {
      await boot.result.catch(ignore)
      return
    }
    this.terminalClosures.clear()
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
    if (this.closing || !this.runtime || this.state.phase !== Phase.Ready) {
      return { ok: false, error: 'Session unavailable.' }
    }
    const result = await this.save()
    if (result.ok && !this.closing && this.state.phase === Phase.Ready) {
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
        this.runtime === runtime && this.state.phase === Phase.Ready && !this.closing
      try {
        await runtime.filesystem.flush()
        if (isLive()) this.update({ saveError: undefined })
        return { ok: true }
      } catch (error) {
        const saveError = `Could not save. ${describe(error)}`
        if (isLive()) {
          this.update({ saveError })
          notifySafely(() => this.onSaveError?.(saveError))
        }
        return { ok: false, error: saveError }
      }
    })
    return this.saving
  }

  openWayland(): Promise<WaylandRuntimePort> {
    if (this.waylandPending) return this.waylandPending
    const runtime = this.runtime
    if (!runtime || this.closing || this.state.phase !== Phase.Ready) {
      return Promise.reject(new Error('Session unavailable.'))
    }
    const { signal } = this.attempt
    const opening = openWaylandRuntime(runtime, signal, this.observeLoad).then(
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
    if (!this.image || this.closing || this.state.phase !== Phase.Ready) {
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
  ): Promise<BootOutcome | undefined> {
    const sent = await this.hostControl?.sendShutdown(mode, timeoutMs)
    if (!sent) {
      if (!strict) {
        await boot.forceStop().catch(() => {})
        return
      }
      await boot.forceStop()
      const outcome = await boot.result
      // Without a delivered request even a coincident power-off cannot confirm it.
      return outcome.kind === BootOutcomeKind.INIT_EXITED ? outcome : undefined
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
      return (await retirement) ?? undefined
    } finally {
      clearTimeout(timer)
    }
  }

  private async shutdownGuest(
    mode: PowerAction,
    timeoutMs: number,
    forceCapMs: number,
    strict = false,
  ): Promise<BootOutcome | undefined> {
    const boot = this.booted
    const outcome = await this.joinHostResources(
      boot ? () => this.stopBootedSystem(boot, mode, timeoutMs, forceCapMs, strict) : undefined,
      strict,
    )
    if (this.booted === boot) this.booted = undefined
    return outcome
  }

  /**
   * Stop the guest with `stopBoot` and wait for the host work it used. All of it ends before this
   * throws what the app's stopping hook threw, and with `strict` what `stopBoot` did too.
   */
  private async joinHostResources(
    stopBoot?: () => Promise<BootOutcome | undefined>,
    strict = false,
  ): Promise<BootOutcome | undefined> {
    this.waiting.abort()
    const provision = this.image?.stop()
    const [hook] = await Promise.allSettled([this.stopping()])
    const [stop] = await Promise.allSettled([stopBoot?.()])
    await this.drainAllTerminals()
    await provision
    await this.slot
    await this.saving
    const failures = (strict ? [hook, stop] : [hook])
      .filter((step) => step.status === 'rejected')
      .map((step): unknown => step.reason)
    if (failures.length > 0)
      throw new AggregateError(failures, sentences(...failures.map(describe)))
    return stop.status === 'fulfilled' ? stop.value : undefined
  }

  private async stopping(): Promise<void> {
    await this.onStopping?.()
  }

  resetHome(): Promise<void> {
    if (this.closing) return this.closing
    // The reset settles once its reboot does, after its own transition ended.
    if (this.resetting) return this.resetting
    if (this.transition) return this.transition
    const { phase, resetFailed } = this.state
    if (!this.runtime) return Promise.resolve()
    if (phase !== Phase.Ready && !resetFailed) return Promise.resolve()
    const { attempt, runtime } = this
    this.ownerTeardown = true
    // The reboot joins presence after the reset transition; the caller waits until it settles.
    const settled = this.settled()
    const resetting = this.begin(Phase.Resetting, () => this.reset(attempt, runtime)).then(
      () => settled,
    )
    this.resetting = resetting
    void resetting.finally(() => {
      if (this.resetting === resetting) this.resetting = undefined
    })
    this.waiting.abort()
    return resetting
  }

  private async reset(attempt: Attempt, runtime: Runtime): Promise<void> {
    const { signal } = attempt
    try {
      await this.shutdownGuest(
        PowerAction.Reboot,
        RESET_SHUTDOWN_TIMEOUT_MS,
        RESET_FORCE_CAP_MS,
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
        message: sentences(
          'Home may be partially removed.',
          describe(error),
          'Confirm reset to retry.',
        ),
      })
      return
    }
    if (!(await this.letGo(attempt))) return
    // The reboot's attempt replaces the old one before Booting shows, so a loss the old runtime
    // reports late reaches nothing; one begun during a close starts aborted.
    const next = this.renew()
    this.ownerTeardown = false
    this.publish({ phase: Phase.Booting })
    if (next.signal.aborted) return
    this.join({ pinned: record, message: 'Home reset.' })
  }

  /**
   * Let a reset's runtime and presence go. A loss met meanwhile decides what follows, and a
   * superseded one keeps presence to recover through it; otherwise any `failure` or disposal
   * failure is shown once presence has left. True when the reset may boot again.
   */
  private async letGo(attempt: Attempt, failure?: string): Promise<boolean> {
    await this.dispose()
    if (attempt.signal.aborted) return false
    if (!attempt.superseded) await this.leaveMembership()
    // A close that came meanwhile settles what the disposal left.
    if (attempt.signal.aborted) return false
    const { loss, failure: disposeFailure } = this.outcome(attempt)
    if (loss) {
      this.afterLoss(attempt, loss)
      return false
    }
    const message = sentences(failure, disposeFailure)
    if (!message) return true
    this.publish({ phase: Phase.Failed, message })
    return false
  }

  /**
   * Close on request. A closed session may still be in the workspace's presence, recovering from
   * a superseded loss; the user's close ends that presence and any join still to come.
   */
  close(): Promise<void> {
    this.stopped = true
    if (this.state.phase !== Phase.Closed) return this.stop()
    this.recovering = false
    if (this.closing || !this.membership) return this.closing ?? Promise.resolve()
    // The leave is this close: another close or an open meanwhile waits for it.
    const leaving: Promise<void> = this.leaveMembership().finally(() => {
      if (this.closing === leaving) this.closing = undefined
    })
    this.closing = leaving
    return leaving
  }

  /** Only the failure the user saw may reload this document. A failed boot still has to leave. */
  reloadUpdate(state: State): Promise<void> {
    if (state !== this.state || state.phase !== Phase.Failed || state.remedy !== Remedy.Reload)
      return Promise.resolve()
    return this.startInNewPage(RELOADING_MESSAGE, { message: state.message, remedy: Remedy.Reload })
  }

  /** Claim one live boot synchronously. Neither queue drained by close waits for this operation. */
  saveAndReload(bootId: number): Promise<void> {
    const { updating, attempt, membership } = this
    if (updating) return updating.bootId === bootId ? updating.done : Promise.resolve()
    if (!membership || !this.canUpdate(bootId, attempt, membership)) return Promise.resolve()
    const update: Update = {
      bootId,
      attempt,
      membership,
      cancelled: false,
      confirmed: false,
      done: Promise.resolve()
        .then(() => this.finishUpdate(update))
        .finally(() => {
          this.updating = undefined
        }),
    }
    this.updating = update
    return update.done
  }

  private canUpdate(bootId: number, attempt: Attempt, membership: PresenceMembership): boolean {
    const { phase, bootId: current, remedy } = this.state
    if (phase !== Phase.Ready || current !== bootId || remedy) return false
    if (this.closing || this.resetting || this.ownerTeardown) return false
    if (!this.belongs(membership) || membership.ended) return false
    return (
      this.attempt === attempt &&
      !attempt.signal.aborted &&
      !attempt.requestedPower &&
      attempt.canSave
    )
  }

  private async finishUpdate(update: Update): Promise<void> {
    const current = () =>
      !update.cancelled && this.canUpdate(update.bootId, update.attempt, update.membership)
    if (!current()) return
    const saved = await this.checkpoint()
    if (!saved.ok || !current()) return
    this.stopped = true
    await this.stop(undefined, update)
    if (!update.confirmed) return
    try {
      await this.platform.site.reload()
    } catch (error) {
      this.publish({ phase: Phase.Failed, remedy: Remedy.Reload, detail: describe(error) })
    }
  }

  /** Close on request, or with `reason` when the session failed. */
  private stop(reason?: string, update?: Update): Promise<void> {
    if (this.state.phase === Phase.Closed) return this.closing ?? Promise.resolve()
    // A parked guest cannot reach its disk to shut down cleanly; the park already saved it.
    const graceful = !reason && !this.attempt.parked
    const flush = graceful && this.state.phase === Phase.Ready
    return this.runClose({
      flush,
      update,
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
              Boolean(update),
            )
        : () => this.abandonGuest(),
    })
  }

  /** Stop the guest without asking it: its storage is gone or the session failed. */
  private async abandonGuest(): Promise<void> {
    try {
      await this.joinHostResources()
    } finally {
      await this.booted?.forceStop().catch(() => {})
    }
  }

  /** Run a close. It never rejects: each step runs whatever the ones before it threw. */
  private runClose(options: CloseOptions): Promise<void> {
    if (this.closing) return this.closing
    this.ownerTeardown = true
    this.closing = Promise.resolve().then(async () => {
      await this.attempt.step(() => this.transition)
      await this.leading?.catch(ignore)
      // The attempt current now: a transition that ended meanwhile may have replaced it, and
      // nothing replaces it while this close runs.
      const { attempt } = this
      const retired = await attempt.step(options.teardown)
      // Whether to flush is decided now: it may have parked, lost its disk or been let go.
      const save = () => this.closingSave(attempt, options.flush && attempt.canSave)
      const finalSave = (await attempt.step(save)) ?? SKIPPED_SAVE
      await this.dispose(Boolean(options.update))
      // The user's close, even one that came during this close, stays closed and shows the loss.
      // A superseded runtime's presence goes on: it follows the new leader or boots from disk.
      const goesOn = attempt.superseded && options.yieldsToLoss && !this.stopped
      if (!goesOn) await attempt.step(() => this.leaveMembership(Boolean(options.update)))
      const { loss, failure } = this.outcome(attempt)
      this.closing = undefined
      // Decided once presence left: a user's close meanwhile stays closed.
      if (loss && options.yieldsToLoss && !this.stopped) {
        this.afterLoss(attempt, loss)
        return
      }
      this.publishClosed(options, finalSave, retired, { loss, failure })
    })
    this.waiting.abort()
    const { attempt } = this
    attempt.abort()
    if (attempt.parked) attempt.releaseParked()
    this.publish({ phase: Phase.Closed, closing: true, saveError: this.state.saveError })
    return this.closing
  }

  /**
   * `failure` is what the close's steps threw or the loss a requested close met; either means the
   * disk may not hold the session's last writes. A lost runtime's disposal rejects with the loss
   * itself, so the loss is shown in place of that rejection; whether the runtime let go of the
   * page is the next createRuntime's to say, through the page guard.
   */
  private publishClosed(
    options: CloseOptions,
    { flushed, saved }: ClosingSave,
    retired: BootOutcome | undefined | void,
    outcome: { readonly loss?: OwnerLoss; readonly failure?: string },
  ): void {
    let failure = outcome.loss?.message ?? outcome.failure
    const { update } = options
    if (update) {
      const poweredOff =
        retired?.kind === BootOutcomeKind.POWER_ACTION && retired.action === PowerAction.PowerOff
      update.confirmed =
        poweredOff &&
        flushed &&
        saved.ok &&
        !update.cancelled &&
        !outcome.loss &&
        outcome.failure === undefined
      const panic = retired && messageForOutcome(retired)
      if (panic) failure = sentences(panic, failure)
      if (!poweredOff && !failure) failure = HALT_UNCONFIRMED
      if ((!flushed || update.cancelled || outcome.loss) && !failure) failure = SAVE_UNCONFIRMED
    }
    const priorError = !flushed && options.preserveSaveError ? this.state.saveError : undefined
    this.publish({
      phase: Phase.Closed,
      haltReason: options.haltReason,
      message: failure ?? options.message,
      synced: flushed && saved.ok && !failure,
      reloading: update?.confirmed,
      saveError: saved.ok ? priorError : saved.error,
    })
  }

  /** Let the attempt's runtime go. It never rejects; `outcome` reports what its steps left. */
  private async dispose(strict = false): Promise<void> {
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
    await attempt.step(() => lazyRegistration?.dispose())
    await attempt.step(() => {
      const closing = hostControl?.close()
      return strict ? closing : closing?.catch(ignore)
    })
    await attempt.step(async () => {
      const wayland = waylandPort ?? (await waylandPending?.catch(() => undefined))
      const closing = wayland?.close()
      await (strict ? closing : closing?.catch(ignore))
    })
    await attempt.release()
  }
}
