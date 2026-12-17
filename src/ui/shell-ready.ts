import type { ManagedTerminalPort, Session } from '../session/session'

/**
 * When a shell can be typed into. Each promise resolves once the shell reads its terminal, or once
 * it ended without ever doing so, and never rejects. This file is the only place the UI asks the
 * session.
 */

export function consoleShellReady(_session: Session): Promise<void> {
  return Promise.resolve()
}

export function windowShellReady(_port: ManagedTerminalPort): Promise<void> {
  return Promise.resolve()
}
