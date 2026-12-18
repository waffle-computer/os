import { ShellMode, type ShellModeValue } from '../../wm'
import { StoredChoice } from './stored-choice'

/** `?shell=console|desktop` picks the mode for this load and remembers it. */
export const SHELL_QUERY_PARAM = 'shell'
export const SHELL_STORAGE_KEY = 'waffle-os.shell'

/**
 * The shell mode until a bootloader chooses it: the `shell` query parameter (remembered for later
 * loads), else the last remembered choice, else Desktop.
 */
export function resolveShellMode(search: string, storage: () => Storage): ShellModeValue {
  const modes = Object.values(ShellMode)
  const stored = new StoredChoice(SHELL_STORAGE_KEY, modes, ShellMode.Desktop, storage)
  const requested = stored.parse(new URLSearchParams(search).get(SHELL_QUERY_PARAM))
  if (requested === null) return stored.read()
  stored.remember(requested)
  return requested
}
