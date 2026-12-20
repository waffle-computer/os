import { ShellMode, type ShellModeValue } from '../../wm/contract'
import { StoredChoice } from './stored-choice'

/** `?shell=console|desktop` picks the mode for this load and remembers it. */
export const SHELL_QUERY_PARAM = 'shell'
export const SHELL_STORAGE_KEY = 'waffle-os.shell'

const MODES = Object.values(ShellMode)

function shellChoice(storage: () => Storage): StoredChoice<ShellModeValue> {
  return new StoredChoice(SHELL_STORAGE_KEY, MODES, ShellMode.Desktop, storage)
}

/**
 * Read the effective shell mode without mutating site storage: the `shell` query parameter if
 * valid, else the last remembered choice, else Desktop.
 */
export function peekShellMode(search: string, storage: () => Storage): ShellModeValue {
  const stored = shellChoice(storage)
  const requested = stored.parse(new URLSearchParams(search).get(SHELL_QUERY_PARAM))
  return requested ?? stored.read()
}

/** Persist the chosen shell mode. Returns `false` when site storage is unavailable or blocked. */
export function rememberShellMode(mode: ShellModeValue, storage: () => Storage): boolean {
  return shellChoice(storage).remember(mode)
}

/**
 * The shell mode until a bootloader chooses it: the `shell` query parameter (remembered for later
 * loads), else the last remembered choice, else Desktop.
 */
export function resolveShellMode(search: string, storage: () => Storage): ShellModeValue {
  const stored = shellChoice(storage)
  const requested = stored.parse(new URLSearchParams(search).get(SHELL_QUERY_PARAM))
  if (requested === null) return stored.read()
  stored.remember(requested)
  return requested
}
