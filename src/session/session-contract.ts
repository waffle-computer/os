import {
  type OwnerLoss,
  OwnerLossReason,
  type RuntimeSupport,
  VfsErrorCode,
} from '@waffle-os/runtime'
import type { joinWorkspace, WorkspacesApi } from '@waffle-os/runtime/workspaces'
import type { Attempt, RuntimeFactory } from './attempt'
import type { Image, Manifest } from './catalog'
import { diagnostic } from './retirement'
import type { SiteData } from './site-data'
import { Phase, Remedy, type State } from './state'
import { describe, failure as failureFields, lossFailure, sentences } from './storage'

export interface Platform extends RuntimeFactory {
  image: Image
  probeRuntimeSupport(): Promise<RuntimeSupport>
  eraseCorrupt: WorkspacesApi['eraseCorrupt']
  joinWorkspace: typeof joinWorkspace
  site: SiteData
}

export interface HostConfirmationPort {
  confirmReset(signal: AbortSignal): Promise<boolean>
  confirmClean(paths: readonly string[], signal: AbortSignal): Promise<boolean>
}

/** Join presence once more for each storage error that can clear on the next start. */
const RETRIED_ONCE: Partial<Record<VfsErrorCode, string>> = {
  [VfsErrorCode.StorageHandoffTimeout]:
    'A closing tab or worker still holds Waffle OS storage. Retrying once.',
  [VfsErrorCode.StorageRestartRequired]:
    "The browser's storage for this site did not work. Trying once more.",
}

export const ERASING_MESSAGE = 'Erasing the damaged workspace.'
export const ERASED_MESSAGE = 'Erased the damaged workspace.'
export const ERASE_FAILED_MESSAGE = 'The damaged workspace was not erased.'
export const RELOADING_MESSAGE = 'Loading the page again.'
export const RESTART_MESSAGE = 'Waffle OS restarted here from the saved disk.'
export const UNOPENED: State = Object.freeze({ phase: Phase.Closed })
export const RESET_CLOSED: State = Object.freeze({ phase: Phase.Closed, synced: true })
export const BOOT_FAILED = 'Waffle OS did not boot.'
export const CLOSE_FAILED = 'Could not close the workspace.'
export const RETRY_RESET_MESSAGE = 'Retry the reset.'

export const BootMode = {
  Boot: 'boot',
  OfflineReset: 'offline-reset',
} as const
export type BootMode = (typeof BootMode)[keyof typeof BootMode]

/** What one boot of this page's runtime does. */
export interface BootPlan {
  readonly mode?: BootMode
  /** Identifies one `resetOfflineHome()` invocation across automatic retries. */
  readonly token?: symbol
  readonly initial?: boolean
  readonly pinned?: Manifest
  readonly message?: string
  /** The errors of `RETRIED_ONCE` that this start already met. */
  readonly retried?: readonly VfsErrorCode[]
  /** Offline reset only: invoked after `replaceOfflineHome` and `letGo` succeed cleanly. */
  readonly onComplete?: () => void
}

/** Phases a caller of `open()` waits for: the session leads, follows, failed or stopped. */
export const SETTLED: readonly Phase[] = [Phase.Ready, Phase.Following, Phase.Failed, Phase.Closed]

/**
 * Whether an update can be behind a failed start. The disk reports its missing Worker as `IoError`.
 * Every other code has its own remedy, and a pinned start is about one version.
 */
export function canBeUpdate(code: VfsErrorCode | undefined, { pinned }: BootPlan): boolean {
  return !pinned && (!code || code === VfsErrorCode.IoError)
}

/** The plan and message of one more try, when `plan` failed with an error that can clear. */
export function secondTry(
  plan: BootPlan,
  code: VfsErrorCode | undefined,
): { readonly plan: BootPlan; readonly message: string } | undefined {
  const { retried = [] } = plan
  const message = code && !retried.includes(code) ? RETRIED_ONCE[code] : undefined
  if (code && message) return { plan: { ...plan, retried: retried.concat(code) }, message }
}

export function offlineSupersededFailure(message: string, failure?: string): State {
  return {
    phase: Phase.Failed,
    code: VfsErrorCode.OwnerLost,
    message: sentences(message, RETRY_RESET_MESSAGE, failure),
    detail: message,
    remedy: Remedy.Retry,
  }
}

export function replaceHomeFailureState(error: unknown): State {
  return {
    phase: Phase.Failed,
    resetFailed: true,
    detail: diagnostic(error),
    message: sentences(
      'Home may be partially removed.',
      describe(error),
      'Confirm reset to retry.',
    ),
  }
}

/** What an ended attempt left: a loss its runtime reported, and what its teardown said. */
export interface Outcome {
  readonly loss?: OwnerLoss
  readonly failure?: string
}

/** Disposal may reject with the loss or with the error that ended the start: each shows once. */
export function takeOutcome(attempt: Attempt, original?: unknown): Outcome {
  const loss = attempt.takeLoss()
  const failures = attempt
    .takeFailures()
    .filter((error) => original === undefined || error !== original)
    .map((error) => diagnostic(error))
    .filter((message) => message !== loss?.message)
  if (failures.length === 0) return { loss }
  return { loss, failure: sentences(CLOSE_FAILED, ...failures) }
}

/**
 * The end of a start that was given up, or whose runtime is still `retained`. Presence
 * distinguishes an abandoned opening from an ended one. Keep the diagnostics until then, without
 * scheduling an automatic recovery or offering an update.
 */
export function abandonedFailure(error: unknown, outcome: Outcome, retained: boolean): State {
  const { loss } = outcome
  const cause = diagnostic(error)
  const browser = failureFields(error).detail
  const detail = sentences(
    cause,
    browser === cause ? undefined : browser,
    loss?.message,
    outcome.failure,
  )
  if (retained) return { phase: Phase.Failed, remedy: Remedy.Unavailable, detail }
  if (loss?.reason !== OwnerLossReason.StorageLost)
    return { phase: Phase.Failed, remedy: Remedy.Retry, detail }
  const fields = lossFailure({ reason: loss.reason, message: loss.message }, false)
  return { phase: Phase.Failed, ...fields, detail }
}

/** `shown` with a reload to offer, if it is still the failure that `failed` led to. */
export function lateReload(shown: State, failed: State): State | undefined {
  if (shown.phase !== failed.phase || shown.closing || shown.remedy !== failed.remedy) return
  return { ...shown, phase: Phase.Failed, remedy: Remedy.Reload }
}
