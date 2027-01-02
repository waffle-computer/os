import {
  BootOutcomeKind,
  PowerAction,
  type BootedSystem,
  type BootOutcome,
  type OwnerLoss,
} from '@waffle-os/runtime'
import type { Attempt } from './attempt'
import type { CheckpointResult } from './host-commands'
import type { HostControlServer } from './host-control'
import type { PresenceMembership } from './presence-membership'
import {
  describe,
  HaltReason,
  Phase,
  ResetOutcomeKind,
  type ResetOutcome,
  type State,
} from './state'
import { sentences } from './storage'

export const INIT_EXECUTABLE = '/sbin/init'
export const RESET_SHUTDOWN_TIMEOUT_MS = 1_000
export const RESET_FORCE_CAP_MS = 1_500
export const POWER_SHUTDOWN_TIMEOUT_MS = 2_000
/**
 * How long past the shutdown timeout the host waits before forcing PID 1 down. It must exceed what
 * init spends after its own SIGTERM grace, which is the `timeout_ms` the request carries: the
 * SIGKILL drain (`SIGKILL_DRAIN_MS`, 250 ms) and `sync(2)` before `reboot(2)` in `execute_shutdown`
 * (build-recipes `packages/init/src/pid1.rs`). Shorter, and the forced stop races a clean shutdown.
 */
export const POWER_FORCE_BUFFER_MS = 800

const SAVE_UNCONFIRMED = 'Could not confirm the final save. Waffle did not reload.'
const HALT_UNCONFIRMED = 'The system did not power off cleanly. Waffle did not reload.'

const ProcessExitKind = {
  Exited: 'exited',
  StartFailed: 'start-failed',
} as const

function formatInitExit(
  outcome: Extract<BootOutcome, { readonly kind: typeof BootOutcomeKind.INIT_EXITED }>,
): string {
  const { exit } = outcome
  if (exit.kind === ProcessExitKind.Exited) return `exit code ${exit.code}`
  if (exit.kind === ProcessExitKind.StartFailed)
    return `could not start ${INIT_EXECUTABLE} (${exit.error})`
  return `signal ${exit.code}`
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

export function messageForOutcome(outcome: BootOutcome): string | undefined {
  if (outcome.kind === BootOutcomeKind.INIT_EXITED) {
    return `Kernel panic: init exited (${formatInitExit(outcome)})`
  }
  return undefined
}

/** A guest can exit on its own or in response to a power action claimed after boot. */
export function observeGuestExit(
  boot: BootedSystem,
  attempt: Attempt,
  isCurrent: () => boolean,
  finish: (reason: HaltReason, message?: string) => void,
): void {
  void boot.result.then(
    (outcome) => {
      if (!isCurrent()) return
      const reason = haltReasonForOutcome(outcome, attempt.requestedPower)
      finish(reason, messageForOutcome(outcome) ?? attempt.powerReason)
    },
    (error: unknown) => {
      if (!isCurrent()) return
      finish(HaltReason.InitExited, `Kernel panic: ${describe(error)}`)
    },
  )
}

export interface Update {
  readonly bootId: number
  readonly attempt: Attempt
  readonly membership: PresenceMembership
  readonly done: Promise<void>
  cancelled: boolean
  confirmed: boolean
}

export interface CloseOptions {
  readonly update?: Update
  /** Check page retention even when no live runtime or error remains on this attempt. */
  readonly checkRetained?: boolean
  /** Invoked synchronously with the state published by this close before microtask listeners run. */
  readonly onSettled?: (state: State) => void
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

export interface ClosingSave {
  readonly flushed: boolean
  readonly saved: CheckpointResult
}

export const SKIPPED_SAVE: ClosingSave = { flushed: false, saved: { ok: true } }

/** Deliver a power action to PID 1, forcing it down if the channel is gone or the grace expires. */
export async function deliverPowerAction(
  boot: BootedSystem,
  hostControl: HostControlServer | undefined,
  mode: PowerAction,
  timeoutMs: number,
  isCurrent: () => boolean,
): Promise<void> {
  const sent = await hostControl?.sendShutdown(mode, timeoutMs)
  if (!sent) {
    await boot.forceStop().catch(() => {})
    return
  }
  const timer = setTimeout(() => {
    if (isCurrent()) void boot.forceStop().catch(() => {})
  }, timeoutMs + POWER_FORCE_BUFFER_MS)
  try {
    await boot.result.catch(() => {})
  } finally {
    clearTimeout(timer)
  }
}

/** Ask PID 1 to stop and enforce the force-stop deadline, optionally requiring proof of stop. */
export async function stopBootedSystem(
  boot: BootedSystem,
  hostControl: HostControlServer | undefined,
  mode: PowerAction,
  timeoutMs: number,
  forceCapMs: number,
  strict: boolean,
): Promise<BootOutcome | undefined> {
  const sent = await hostControl?.sendShutdown(mode, timeoutMs)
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

/**
 * Compute the closed state from a close's flush, retirement, and loss/failure outcome.
 * `failure` is what the close's steps threw or the loss a requested close met; either means the
 * disk may not hold the session's last writes.
 */
export function buildClosedState(
  options: CloseOptions,
  { flushed, saved }: ClosingSave,
  retired: BootOutcome | undefined | void,
  outcome: { readonly loss?: OwnerLoss; readonly failure?: string },
  currentSaveError: string | undefined,
): State {
  let failure = outcome.failure
  if (outcome.loss)
    failure = failure ? sentences(outcome.loss.message, failure) : outcome.loss.message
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
  const priorError = !flushed && options.preserveSaveError ? currentSaveError : undefined
  return {
    phase: Phase.Closed,
    haltReason: options.haltReason,
    message: failure ?? options.message,
    synced: flushed && saved.ok && !failure,
    reloading: update?.confirmed,
    saveError: saved.ok ? priorError : saved.error,
  }
}

export interface RetainedCheckContext {
  readonly hadRuntime: boolean
  readonly retainedError?: string
  readonly options: CloseOptions
  readonly wasFailed: boolean
  readonly attemptOwnsPage: boolean
  readonly failure?: string
  readonly loss?: OwnerLoss
}

export function shouldCheckRetainedOnClose(context: RetainedCheckContext): boolean {
  return (
    context.hadRuntime ||
    Boolean(context.retainedError) ||
    Boolean(context.options.checkRetained) ||
    (!context.wasFailed && context.attemptOwnsPage) ||
    Boolean(context.options.yieldsToLoss) ||
    Boolean(context.options.update) ||
    Boolean(context.failure) ||
    Boolean(context.loss)
  )
}

export function offlineFollowerOutcome(settled: State, followingState: State): ResetOutcome {
  if (settled.phase !== Phase.Closed || Boolean(settled.message) || Boolean(settled.saveError)) {
    return { kind: ResetOutcomeKind.Failed, state: settled }
  }
  return { kind: ResetOutcomeKind.Following, state: followingState }
}
