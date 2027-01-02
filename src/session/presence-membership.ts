import {
  PresenceRole,
  type LeaderRuntime,
  type PresenceStartup,
  type PresenceState,
  type WorkspacePresence,
} from '@waffle-os/runtime/workspaces'
import type { Platform } from './session-contract'
import { WORKSPACE } from './storage'

function ignore(): void {}

/** What a membership reports to the session that joined it. */
export interface MembershipHost {
  /** Presence found no leader: boot this page's runtime and lead with it. */
  lead(membership: PresenceMembership, startup: PresenceStartup): Promise<LeaderRuntime>
  changed(membership: PresenceMembership, state: PresenceState): void
  ended(membership: PresenceMembership, error: Error | undefined): void
}

/**
 * This page's part in the workspace's presence, joined once. It outlives its `Ended` role: the
 * runtime's presence reports that before its locks and channel are gone, so leaving returns that
 * same teardown to every caller, and only a finished leave lets a later membership join.
 * Leaving aborts `signal`, which every boot this membership started runs under.
 */
export class PresenceMembership {
  readonly terminalFormat: string
  private readonly controller = new AbortController()
  private readonly presence: WorkspacePresence
  /** A successful leave settles teardown even when the membership itself failed. */
  private endError?: Error
  private leaving?: { outcome: Promise<void>; settled: Promise<void> }
  /** Presence reported `Ended`; leaving still waits for its teardown. */
  ended = false

  /** Throws when the page cannot take part, such as without Web Locks. */
  constructor(platform: Pick<Platform, 'joinWorkspace' | 'terminalFormat'>, host: MembershipHost) {
    this.terminalFormat = platform.terminalFormat
    this.presence = platform.joinWorkspace(WORKSPACE, {
      terminalFormat: this.terminalFormat,
      start: (startup) => host.lead(this, startup),
    })
    const report = (state: PresenceState) => {
      if (this.ended) return
      if (state.role !== PresenceRole.Ended) {
        host.changed(this, state)
        return
      }
      this.ended = true
      this.endError ??= state.error
      host.ended(this, state.error)
    }
    this.presence.onChange = report
    // In a page from before the site's data was cleared it ends before anything can listen.
    const { state } = this.presence
    if (state.role === PresenceRole.Ended) queueMicrotask(() => report(state))
  }

  get lease(): WorkspacePresence['lease'] {
    return this.presence.lease
  }

  get view(): WorkspacePresence['view'] {
    return this.presence.view
  }

  get signal(): AbortSignal {
    return this.controller.signal
  }

  get state(): PresenceState {
    return this.presence.state
  }

  /** Stop acting for this membership and leave presence; settles once presence tore down. */
  leave(strict = false): Promise<void> {
    this.controller.abort()
    if (!this.leaving) {
      const outcome = this.presence.leave().then(() => {
        if (this.endError) throw this.endError
      })
      this.leaving = { outcome, settled: outcome.catch(ignore) }
    }
    // Ordinary closes are best effort. Navigation needs proof that the same leave completed.
    return strict ? this.leaving.outcome : this.leaving.settled
  }
}
