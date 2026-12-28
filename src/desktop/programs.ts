import { ProgramState } from '../session/catalog'
import type { ProgramEntry } from '../session/host-commands'
import type { Session } from '../session/session'
import type { ClipboardLike } from '../clipboard'

export interface InstalledProgram extends Pick<ProgramEntry, 'name' | 'aliases' | 'path'> {
  showPath(): string | undefined
  copyPath?(): Promise<boolean>
}

async function copyPath(
  clipboard: ClipboardLike,
  path: string | undefined,
  current: () => boolean,
) {
  if (!path) return false
  try {
    await clipboard.writeText(path)
  } catch {
    if (!current()) return false
    throw new Error('Could not copy the executable path.')
  }
  return current()
}

/** Validate the displayed path against the active boot's inventory on every pick. */
export function programSearch(
  session: Pick<Session, 'listPrograms'>,
  clipboard: ClipboardLike | null,
  current: () => boolean,
) {
  const installed = () => {
    if (!current()) return []
    return session.listPrograms().filter((entry) => entry.state.kind === ProgramState.Installed)
  }
  function result({ name, aliases, path }: ProgramEntry): InstalledProgram {
    const showPath = () =>
      installed().find((entry) => entry.name === name && entry.path === path)?.path
    return {
      name,
      aliases,
      path,
      showPath,
      copyPath: clipboard ? () => copyPath(clipboard, showPath(), current) : undefined,
    }
  }
  return (): readonly InstalledProgram[] => installed().map(result)
}
