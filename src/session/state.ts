import type { VfsErrorCode } from '@waffle-os/runtime'
import type { storageInfo } from './storage'

export const Phase = {
  Booting: 'booting',
  Busy: 'busy',
  Ready: 'ready',
  Resetting: 'resetting',
  Failed: 'failed',
  Closed: 'closed',
} as const
export type Phase = (typeof Phase)[keyof typeof Phase]

export const HaltReason = {
  PowerOff: 'poweroff',
  Halt: 'halt',
  Reboot: 'reboot',
  InitExited: 'init-exited',
  Released: 'released',
  OwnershipLost: 'ownership-lost',
  Stopped: 'stopped',
  /** Another tab wrote the workspace while this one was parked; a reboot from disk follows. */
  Superseded: 'superseded',
} as const
export type HaltReason = (typeof HaltReason)[keyof typeof HaltReason]

export const Remedy = { Retry: 'retry', EraseWorkspace: 'erase-workspace' } as const
export type Remedy = (typeof Remedy)[keyof typeof Remedy]

export const Wait = {
  /** A previous owner's OPFS handles are still closing. */
  StorageHandoff: 'storage-handoff',
  /** Another owner still holds the workspace lock. */
  PreviousOwner: 'previous-owner',
} as const
export type Wait = (typeof Wait)[keyof typeof Wait]

export interface State {
  readonly phase: Phase
  readonly bootId?: number
  readonly message?: string
  readonly backend?: string
  readonly storage?: Awaited<ReturnType<typeof storageInfo>>
  readonly saveError?: string
  readonly ownershipLost?: boolean
  readonly haltReason?: HaltReason
  readonly synced?: boolean
  readonly closing?: boolean
  readonly releasing?: boolean
  readonly resetFailed?: boolean
  /** Booting: what startup is waiting for; `message` says it for the user. */
  readonly wait?: Wait
  /** Failed: the runtime's storage error code. */
  readonly code?: VfsErrorCode
  /** Failed: the browser's own error text, verbatim. */
  readonly detail?: string
  /** Failed: what the user can do about it. */
  readonly remedy?: Remedy
  /** Ready: storage is parked while the page is hidden. `bootId` survives a reattach in place. */
  readonly parked?: boolean
}

export const Consent = { Release: 'release', Decline: 'decline' } as const
export const TakeoverStatus = { Busy: 'busy' } as const
export const Refusal = {
  Unresponsive: 'unresponsive',
  FlushFailed: 'flush-failed',
  Declined: 'declined',
} as const
export const WORKSPACE_BUSY = 'WORKSPACE_BUSY'
export const BUSY_POLICY = 'error'
