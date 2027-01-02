import type { Session } from '../session/session'
import type { ConfirmBar, ConfirmRequestOptions } from '../ui/confirm-bar'
import type { TerminalLaunch } from '../ui/terminal-launch'

export interface TerminalApp extends TerminalLaunch {
  readonly path: string
  readonly desktopOnly?: boolean
  readonly closePrompt?: ConfirmRequestOptions
}

const CODEX = '/usr/bin/codex'

/** Only these constants supply shell text. A failed program leaves Bash and its error visible. */
function app(title: string, path: string, args = ''): TerminalApp {
  return { title, path, command: path + args + ' && exit' }
}

const APPS: readonly TerminalApp[] = [
  app('Bun', '/opt/bin/bun', ' repl'),
  app('Pi', '/opt/bin/pi'),
  app('Codex', CODEX),
  app('Codex · Resume last session', CODEX, ' resume --last'),
  {
    ...app('Blender', '/usr/bin/blender'),
    desktopOnly: true,
    closePrompt: {
      id: 'close-blender-terminal',
      title: 'Close the Blender terminal?',
      detail: 'This also stops Blender. Any unsaved changes will be lost.',
      confirmLabel: 'Close terminal',
      danger: true,
    },
  },
]

export function terminalApps(session: Pick<Session, 'hasProgram'>, phone: boolean) {
  return APPS.filter((item) => !(phone && item.desktopOnly) && session.hasProgram(item.path))
}

export function terminalLaunch(app: TerminalApp, bar: ConfirmBar): TerminalLaunch {
  const { closePrompt } = app
  if (!closePrompt) return app
  return { ...app, confirmClose: (signal) => bar.request(closePrompt, signal) }
}
