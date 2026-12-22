import { jest } from 'bun:test'
import { encode } from '../../../src/session/disk'
import { LINE_EDITOR_READS } from '../../../src/session/shell-startup'
import type { fixture } from '../fixture'

export const PROMPT = encode(`${LINE_EDITOR_READS}~ $ `)
/** Longer than the quiet time that ends a boot's start, and shorter than a download's stall. */
const PAST_QUIET_MS = 3_000

type App = Pick<ReturnType<typeof fixture>, 'session' | 'boots'>

/** Shows the console's prompt. The timers stand still from here until `endQuiet`. */
export async function consolePrompt({ session, boots }: App) {
  jest.useFakeTimers()
  boots.at(-1)!.consoleHandle.pushOutput(PROMPT)
  return session.console.ready
}

/** The quiet time after the last prompt passes, which ends the boot's start. */
export function endQuiet(): void {
  jest.advanceTimersByTime(PAST_QUIET_MS)
  jest.useRealTimers()
}

/** Takes the boot past its start, so that every program downloads. */
export async function startOver(app: App) {
  await consolePrompt(app)
  endQuiet()
}
