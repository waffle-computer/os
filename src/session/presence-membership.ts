import {
  PresenceRole,
  type joinWorkspace,
  type LeaderRuntime,
  type PresenceStartup,
  type PresenceState,
  type WorkspacePresence,
} from '@waffle-os/runtime/workspaces'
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
  private readonly controller = new AbortController()
  private readonly presence: WorkspacePresence
  private leaving?: Promise<void>
  /** Presence reported `Ended`; leaving still waits for its teardown. */
  ended = false

  /** Throws when the page cannot take part, such as without Web Locks. */
  constructor(join: typeof joinWorkspace, host: MembershipHost) {
    this.presence = join(WORKSPACE, { start: (startup) => host.lead(this, startup) })
    const report = (state: PresenceState) => {
      if (state.role !== PresenceRole.Ended) {
        host.changed(this, state)
        return
      }
      this.ended = true
      host.ended(this, state.error)
    }
    this.presence.onChange = report
    // In a page from before the site's data was cleared it ends before anything can listen.
    const { state } = this.presence
    if (state.role === PresenceRole.Ended) queueMicrotask(() => report(state))
  }

  get signal(): AbortSignal {
    return this.controller.signal
  }

  get state(): PresenceState {
    return this.presence.state
  }

  /** Stop acting for this membership and leave presence; settles once presence tore down. */
  leave(): Promise<void> {
    this.controller.abort()
    this.leaving ??= this.presence.leave().catch(ignore)
    return this.leaving
  }
}
