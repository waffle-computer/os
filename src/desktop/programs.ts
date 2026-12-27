import { ProgramState } from '../session/catalog'
import type { ProgramEntry } from '../session/host-commands'
import type { Session } from '../session/session'
import type { ClipboardLike } from '../clipboard'

export interface InstalledProgram extends Pick<ProgramEntry, 'name' | 'aliases' | 'path'> {
  copyPath(): Promise<boolean>
}

/** Only a path from the active boot's inventory may reach the host clipboard. */
export function programSearch(
  session: Pick<Session, 'listPrograms'>,
  clipboard: ClipboardLike | null,
  current: () => boolean,
) {
  if (!clipboard) return
  const installed = () => {
    if (!current()) return []
    return session.listPrograms().filter((entry) => entry.state.kind === ProgramState.Installed)
  }
  return (): readonly InstalledProgram[] =>
    installed().map(({ name, aliases, path }) => ({
      name,
      aliases,
      path,
      async copyPath() {
        if (!installed().some((entry) => entry.name === name && entry.path === path)) return false
        try {
          await clipboard.writeText(path)
        } catch {
          if (!current()) return false
          throw new Error('Could not copy the executable path.')
        }
        return current()
      },
    }))
}
