import { EarlyInput } from './early-input'

/** A fixed first command supplied by a trusted presenter. */
export interface TerminalLaunch {
  readonly title: string
  readonly command: string
  /** Ask before hanging up the PTY, for example when that would discard a document. */
  confirmClose?(signal: AbortSignal): Promise<boolean>
}

/** Seed the same queue as typing, before the window can take its first key. */
export function launchInput(launch?: TerminalLaunch) {
  const early = new EarlyInput()
  if (launch) {
    const line = new TextEncoder().encode(launch.command + '\r')
    void early.write(line).catch(() => early.refused())
  }
  return early
}
