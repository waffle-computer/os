import type { VfsErrorCode } from '@waffle-os/runtime'

export const Phase = {
  Booting: 'booting',
  Ready: 'ready',
  /** Another tab runs Waffle OS; this one waits to take over when that tab goes. */
  Following: 'following',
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
  Stopped: 'stopped',
  /** Another tab wrote the workspace while this one was parked; a reboot from disk follows. */
  Superseded: 'superseded',
} as const
export type HaltReason = (typeof HaltReason)[keyof typeof HaltReason]

export const Remedy = {
  /** No action is safe until the page's runtime releases it. */
  Unavailable: 'unavailable',
  Retry: 'retry',
  Reload: 'reload',
  EraseWorkspace: 'erase-workspace',
  /** Only a confirmed loss starts a fresh workspace in a new document. */
  StartFresh: 'start-fresh',
} as const
export type Remedy = (typeof Remedy)[keyof typeof Remedy]

export const Wait = {
  /** Presence is waiting for an earlier runtime to stop before starting this one. */
  Retirement: 'retirement',
  /** A previous owner's OPFS handles are still closing. */
  StorageHandoff: 'storage-handoff',
  /** Another owner still holds the workspace lock. */
  PreviousOwner: 'previous-owner',
  /** Booting: a page that does not answer, likely suspended, has held the workspace for seconds. */
  SuspendedLeader: 'suspended-leader',
  /** Booting: a tab from before the site's data was cleared may still have its files open. */
  OldPage: 'old-page',
  /** Following: the leading tab is still starting. */
  Leader: 'leader',
  /** Following: the leading tab runs another version of Waffle OS. */
  OtherVersion: 'other-version',
} as const
export type Wait = (typeof Wait)[keyof typeof Wait]

export interface State {
  readonly phase: Phase
  readonly bootId?: number
  readonly message?: string
  readonly backend?: string
  readonly saveError?: string
  readonly haltReason?: HaltReason
  readonly synced?: boolean
  readonly closing?: boolean
  /** Closed and saved. No boot action while the browser leaves this document. */
  readonly reloading?: boolean
  readonly resetFailed?: boolean
  /** Booting or Following: what the tab is waiting for; `message` says it for the user. */
  readonly wait?: Wait
  /** Failed: the runtime's storage error code. */
  readonly code?: VfsErrorCode
  /** Failed: the browser's own error text, verbatim. */
  readonly detail?: string
  /** Failed: what the user can do about it. */
  readonly remedy?: Remedy
  /** Failed or Closed: an update removed files of this page. A reload is offered beside the remedy. */
  readonly updated?: boolean
  /** Ready: storage is parked while the page is hidden. `bootId` survives a reattach in place. */
  readonly parked?: boolean
}

// Under presence a refused lock is a wait: the page that holds it leads, and this one follows.
export const BUSY_POLICY = 'wait'

export const ResetOutcomeKind = {
  Reset: 'reset',
  Following: 'following',
  Failed: 'failed',
} as const
export type ResetOutcomeKind = (typeof ResetOutcomeKind)[keyof typeof ResetOutcomeKind]

export interface ResetOutcome {
  readonly kind: ResetOutcomeKind
  readonly state: State
}

export function checkContext(secure: boolean, isolated: boolean, topLevel: boolean): void {
  if (!secure) throw new Error('A secure context is required.')
  if (!topLevel) throw new Error('Embedded pages cannot open this workspace.')
  if (!isolated) throw new Error('Cross-origin isolation is missing. Check COOP and COEP headers.')
}

export function describe(error: unknown): string {
  if (error instanceof Error) return error.message || error.name || 'Unknown error'
  return typeof error === 'string' && error ? error : 'Unknown error'
}

/** A full stop or the like, which a closing bracket or quote may follow. */
const SENTENCE_END = /[.!?…][)\]"'”’]*$/

/** Joins the parts there are, each ended as a sentence: an error's own text may lack a full stop. */
export function sentences(...parts: readonly (string | undefined)[]): string {
  return parts
    .map((part) => part?.trim() ?? '')
    .filter(Boolean)
    .map((part) => (SENTENCE_END.test(part) ? part : `${part}.`))
    .join(' ')
}
