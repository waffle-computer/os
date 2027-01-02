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
  readonly console: string | null
}

/** Keep grants and metadata together from the first prompt through the last viewer's pull. */
export class TerminalShares {
  private current?: Publication
  private readonly ending = new Set<SharedTerminal>()

  /** Omitting a terminal revokes its viewers, even after local EOF. Never add one on exit. */
  finish(terminal: SharedTerminal, changed: () => void): void {
    if (this.ending.has(terminal)) return
    if (!this.current?.terminals.some((grant) => grant.terminal === terminal)) return
    this.ending.add(terminal)
    void terminal.settled.then(() => {
      if (this.ending.delete(terminal)) changed()
    })
  }

  reconcile(lease: LeaderLease | undefined, entries?: Iterable<LocalTerminal>): void {
    const previous = this.current
    // A running boot serves its first (possibly empty) set. A stopping one only withdraws.
    if (!lease || lease.signal.aborted || (!entries && previous?.lease !== lease)) {
      this.ending.clear()
      this.current = undefined
      return
    }
    if (!entries || lease !== previous?.lease) this.ending.clear()
    const terminals: TerminalGrant[] = []
    let console: string | null = null
    for (const entry of entries ?? []) {
      if (!entry.opened || !entry.handshakeDone || entry.callerClosed) continue
      if (entry.io.readiness !== ShellReadiness.Ready || this.ending.has(entry.shared)) continue
      const terminal = entry.shared
      terminals.push({ terminal, writable: true })
      if (entry.primary) console = terminal.id
    }
    if (previous && this.ending.size) {
      for (const [index, grant] of previous.terminals.entries()) {
        if (!this.ending.has(grant.terminal)) continue
        terminals.splice(index, 0, grant)
        if (grant.terminal.id === previous.console) console = previous.console
      }
    }
    if (
      previous?.lease === lease &&
      previous.terminals.length === terminals.length &&
      terminals.every(({ terminal }, i) => previous.terminals[i]?.terminal === terminal)
    )
      return

    const publication = { lease, terminals, console }
    this.current = publication
    const live = () => this.current === publication && !lease.signal.aborted
    const extras = terminals.map(({ terminal }) => terminal.id).filter((id) => id !== console)
    lease.publish({ console, extras })
    if (live()) lease.serve(() => (live() ? { terminals } : {}))
  }
}
