import type { HostCommandWriter } from '../host-commands'
import type { TerminalIo } from '../terminal-io'

export const DesktopProgram = {
  Waffle: 'waffle',
  Open: 'open',
  XdgOpen: 'xdg-open',
} as const
export type DesktopProgram = (typeof DesktopProgram)[keyof typeof DesktopProgram]

export interface TerminalOrigin {
  readonly io: TerminalIo
  current(): boolean
}

/** Only the session can identify a socket peer and the lifetime of its terminal. */
export interface GuestCommand {
  readonly cmd: DesktopProgram
  readonly argv: readonly string[]
  readonly cwd: string
  readonly pid: number
  readonly signal: AbortSignal
  origin(): Promise<TerminalOrigin | undefined>
}

export type GuestDispatch = (request: GuestCommand, writer: HostCommandWriter) => Promise<void>
