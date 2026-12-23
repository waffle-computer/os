import type { LeaderLease, SharedTerminal, TerminalGrant } from '@waffle-os/runtime/workspaces'
import { ShellReadiness, type ShellSignal } from '../shell-startup'

export interface LocalTerminal {
  readonly shared: SharedTerminal
  readonly primary: boolean
  readonly io: ShellSignal
  handshakeDone: boolean
  opened: boolean
  callerClosed: boolean
}

interface Publication {
  readonly lease: LeaderLease
  readonly terminals: TerminalGrant[]
}

/** The metadata and writable grants always describe the same live, started shells. */
export class TerminalShares {
  private current?: Publication

  reconcile(lease: LeaderLease | undefined, entries?: Iterable<LocalTerminal>): void {
    const previous = this.current
    if (!lease || lease.signal.aborted) {
      this.current = undefined
      return
    }
    // A running boot serves its first (possibly empty) set. A stopping one only withdraws.
    if (!entries && previous?.lease !== lease) return
    const terminals: TerminalGrant[] = []
    let console: string | null = null
    const extras: string[] = []
    for (const entry of entries ?? []) {
      if (!entry.opened || !entry.handshakeDone || entry.callerClosed) continue
      if (entry.io.readiness !== ShellReadiness.Ready) continue
      const terminal = entry.shared
      terminals.push({ terminal, writable: true })
      if (entry.primary) console = terminal.id
      else extras.push(terminal.id)
    }
    if (
      previous?.lease === lease &&
      previous.terminals.length === terminals.length &&
      terminals.every(({ terminal }, i) => previous.terminals[i]?.terminal === terminal)
    )
      return

    const publication = { lease, terminals }
    this.current = publication
    const live = () => this.current === publication && !lease.signal.aborted
    lease.publish({ console, extras })
    if (live()) lease.serve(() => (live() ? { terminals } : {}))
  }
}
