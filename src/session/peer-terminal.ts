import type { TerminalOrigin } from './desktop-command'
import type { TrackedTerminal } from './terminals/local-terminals'
import { INIT_PID, processState, ZOMBIE, type ProcessFiles } from './terminals/login-shell'

/** A detached child can have no controlling terminal, or a nested PTY of its own. */
export async function terminalOrigin(
  files: ProcessFiles,
  terminals: ReadonlyMap<string, TrackedTerminal>,
  peer: number,
  signal: AbortSignal,
): Promise<TerminalOrigin | undefined> {
  const shells = new Map<number, TrackedTerminal>()
  for (const entry of terminals.values()) {
    if (entry.pid !== undefined) shells.set(entry.pid, entry)
  }
  if (!shells.size) return
  const seen = new Set<number>()
  let pid = peer
  while (pid > INIT_PID && Number.isSafeInteger(pid) && !seen.has(pid) && !signal.aborted) {
    seen.add(pid)
    const state = await processState(files, pid)
    if (!state || state.state === ZOMBIE || signal.aborted) return
    const terminal = shells.get(pid)
    if (!terminal) {
      pid = state.parent
      continue
    }
    return {
      io: terminal.io,
      current: () =>
        !signal.aborted &&
        terminals.get(terminal.key) === terminal &&
        terminal.pid === pid &&
        terminal.opened &&
        !terminal.callerClosed &&
        terminal.io.attached,
    }
  }
}
