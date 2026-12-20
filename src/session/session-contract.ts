import { VfsErrorCode, type RuntimeSupport } from '@waffle-os/runtime'
import type { joinWorkspace, WorkspacesApi } from '@waffle-os/runtime/workspaces'
import type { RuntimeFactory } from './attempt'
import type { Image, Manifest } from './catalog'
import { diagnostic } from './retirement'
import type { SiteData } from './site-data'
import { Phase, Remedy, type State } from './state'
import { describe, sentences } from './storage'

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
export const RETRIED_ONCE: Partial<Record<VfsErrorCode, string>> = {
  [VfsErrorCode.StorageHandoffTimeout]:
    'A closing tab or worker still holds Waffle OS storage. Retrying once.',
  [VfsErrorCode.StorageRestartRequired]:
    "The browser's storage for this site did not work. Trying once more.",
}

export const OWNERSHIP_LOST_MESSAGE = 'Workspace ownership was lost. Session paused.'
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
