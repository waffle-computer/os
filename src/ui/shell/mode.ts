import { ShellMode, type ShellModeValue } from '../../wm'

/** `?shell=console|desktop` picks the mode for this load and remembers it. */
export const SHELL_QUERY_PARAM = 'shell'
export const SHELL_STORAGE_KEY = 'waffle-os.shell'

const MODES: readonly string[] = Object.values(ShellMode)

function parseMode(value: string | null): ShellModeValue | null {
  return value !== null && MODES.includes(value) ? (value as ShellModeValue) : null
}

/** `localStorage` may throw (blocked storage, sandboxed frames) or be missing. */
function readStored(storage: () => Storage): ShellModeValue | null {
  try {
    return parseMode(storage().getItem(SHELL_STORAGE_KEY))
  } catch {
    return null
  }
}

function remember(storage: () => Storage, mode: ShellModeValue): void {
  try {
    storage().setItem(SHELL_STORAGE_KEY, mode)
  } catch {
    // The mode still applies to this load.
  }
}

/**
 * The shell mode until a bootloader chooses it: the `shell` query parameter (remembered for later
 * loads), else the last remembered choice, else Desktop.
 */
export function resolveShellMode(search: string, storage: () => Storage): ShellModeValue {
  const requested = parseMode(new URLSearchParams(search).get(SHELL_QUERY_PARAM))
  if (requested !== null) {
    remember(storage, requested)
    return requested
  }
  return readStored(storage) ?? ShellMode.Desktop
}
