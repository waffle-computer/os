import {
  Source,
  invalid,
  refused,
  type CommandContext,
  type OpenInput,
  type Outcome,
  type Result,
} from '../commands/contract'
import { openTerminal } from '../commands/terminal'
import { homePath } from '../session/home/paths'
import { MAIN_OUTPUT, type WmFrame } from '../wm'
import { App, matchesApp, pinned, type AppName, type DesktopHost } from './contracts'
import type { FilesModel } from './files/model'

const STALE = 'The window is no longer available.'

export interface OpenHost {
  readonly services: Pick<
    DesktopHost,
    'files' | 'newTerminal' | 'canOpenTerminal' | 'openEditor' | 'fileHandler'
  >
  frame(): WmFrame
  mountKey(id: string): symbol | undefined
  focus(id: string): void
  showFiles(model: FilesModel): string | undefined
  showSettings(): string | undefined
  selectPage(page: string): boolean
}

function existing(host: OpenHost, app: AppName) {
  const { windows, outputs } = host.frame()
  return outputs.get(MAIN_OUTPUT)?.liveWindowIds.find((id) => matchesApp(windows.get(id)!, app))
}

function opened(context: CommandContext, id: string | null | undefined, changed: boolean): Result {
  const target = id && context.windowId(id)
  if (!target || !context.current()) return refused(STALE)
  return { ok: true, target, changed }
}

function activate(host: OpenHost, id: string, context: CommandContext): Outcome {
  const frame = host.frame()
  const key = host.mountKey(id)
  if (!key) return refused(STALE)
  host.focus(id)
  if (host.frame().focusedId !== id || host.mountKey(id) !== key) return refused(STALE)
  return opened(context, id, frame.focusedId !== id)
}

async function openPath(
  host: OpenHost,
  model: FilesModel,
  path: string,
  folder: boolean,
  id: string | undefined,
  context: CommandContext,
): Promise<Result> {
  // Show a person's selection and any read error immediately. Automation must first
  // prove the path opens, without disturbing the user's window on failure.
  const interactive = context.source === Source.User
  const focus = host.frame().focusedId
  if (interactive && !id) {
    id = host.showFiles(model)
    if (!id) return refused(STALE)
  }
  const key = id && host.mountKey(id)
  if (id && !key) return refused(STALE)
  const current = () => {
    if (!context.current() || host.services.files() !== model) return false
    if (!id) return !existing(host, App.Files)
    return host.mountKey(id) === key && host.frame().windows.has(id)
  }
  if (interactive && id && host.frame().focusedId !== id) host.focus(id)
  if (!current()) return refused(STALE)
  const before = model.state.preview?.entry.path ?? model.state.path
  let error: string | undefined
  const report = (message: string) => {
    error = message
  }
  const state = await model.open(path, {
    current,
    folder,
    report: interactive ? undefined : report,
  })
  if (!current()) return refused(STALE)
  if (!state) return refused(error ?? 'The file could not be opened.')
  if (!id) return opened(context, host.showFiles(model), true)
  // A file read must not reclaim focus from a newer selection.
  if (!interactive && focus !== id && host.frame().focusedId === focus)
    return activate(host, id, context)
  return opened(context, id, path !== before || (interactive && focus !== id))
}

async function editor(host: OpenHost, path: string | undefined, context: CommandContext) {
  const { openEditor } = host.services
  if (!openEditor) return refused('Editor is unavailable.')
  const previous = existing(host, App.Editor)
  const key = previous && host.mountKey(previous)
  if (previous && !key) return refused(STALE)
  let id: string | null
  try {
    id = await openEditor(path, context.signal)
  } catch {
    return refused('Editor could not open this item.')
  }
  if (!id || !context.current() || host.services.openEditor !== openEditor) return refused(STALE)
  const view = host.frame().windows.get(id)
  if (!view || view.output !== MAIN_OUTPUT || !matchesApp(view, App.Editor) || !host.mountKey(id))
    return refused(STALE)
  if (previous === id && host.mountKey(id) !== key) return refused(STALE)
  if (!view.focused) return activate(host, id, context)
  const target = context.windowId(id)
  if (!target) return refused(STALE)
  return { ok: true, target } as const
}

function handlePath(
  host: OpenHost,
  app: AppName,
  path: string,
  folder: boolean,
  context: CommandContext,
): Outcome {
  if (!context.current()) return refused(STALE)
  if (app === App.Editor && !folder) return editor(host, path, context)
  if (app !== App.Files) return refused('This app cannot open that path.')
  const model = host.services.files()
  if (!model) return refused('Files is unavailable.')
  return openPath(host, model, path, folder, existing(host, app), context)
}

function routePath(
  host: OpenHost,
  name: string,
  app: AppName | undefined,
  context: CommandContext,
): Outcome {
  const path = homePath(name, context.cwd)
  if (!path) return refused('Choose a file or folder inside Home.')
  const folder = /\/\.?$/.test(name)
  const { fileHandler } = host.services
  if (app || !fileHandler) return handlePath(host, app ?? App.Files, path, folder, context)
  return Promise.try(fileHandler, path, context.signal).then(
    (chosen) => {
      if (host.services.fileHandler !== fileHandler) return refused(STALE)
      return handlePath(host, chosen, path, folder, context)
    },
    () => refused('No app could open this item.'),
  )
}

export function launch(host: OpenHost, input: OpenInput, context: CommandContext): Outcome {
  if (!context.current()) return refused(STALE)
  const { services } = host
  const { path, page } = input
  if (input.app === undefined && path === undefined) return invalid('Choose an app or path.')
  const name = input.app ?? App.Files
  const app = pinned.find((item) => item.toLowerCase() === name.toLowerCase())
  if (!app || (app === App.Editor && !services.openEditor))
    return refused('App unavailable. Run waffle list to see available apps.')
  if (app === App.Terminal) return openTerminal(services, host.frame, input, context)
  if (input.additional) return refused('Only Terminal supports new instances.')
  if ((input.output ?? MAIN_OUTPUT) !== MAIN_OUTPUT || !host.frame().outputs.has(MAIN_OUTPUT))
    return refused('This app is unavailable on that desktop.')
  if (path !== undefined) return routePath(host, path, input.app ? app : undefined, context)
  if (page !== undefined && (app !== App.Settings || !host.selectPage(page)))
    return invalid('Unknown Settings page.')
  const id = existing(host, app)
  if (id) return activate(host, id, context)
  if (app === App.Settings) return opened(context, host.showSettings(), true)
  if (app === App.Editor) return editor(host, undefined, context)
  const model = services.files()
  if (!model) return refused('Files is unavailable.')
  // The guest may have written since boot, even on a disk without a live watch.
  model.reload()
  return opened(context, host.showFiles(model), true)
}
