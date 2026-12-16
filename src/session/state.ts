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
} as const
export type HaltReason = (typeof HaltReason)[keyof typeof HaltReason]

export const Remedy = { Retry: 'retry' } as const
export type Remedy = (typeof Remedy)[keyof typeof Remedy]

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
  /** Failed: the runtime's storage error code. */
  readonly code?: VfsErrorCode
  /** Failed: the browser's own error text, verbatim. */
  readonly detail?: string
  /** Failed: what the user can do about it. */
  readonly remedy?: Remedy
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
