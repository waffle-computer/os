import { Presentation, WindowKind, WindowStateKey, WmCommandKind as Op } from '../wm'
import { desktopNumber, type TaskView, type WindowTarget, type Workspaces } from './actions'
import { App, matchesApp, pinned, type AppName } from './contracts'

interface TaskWindow {
  readonly view: TaskView
  readonly target: WindowTarget
}

export type Task =
  | { readonly app: AppName; readonly label: AppName; readonly windows: readonly TaskWindow[] }
  | { readonly app?: never; readonly label: string; readonly windows: readonly [TaskWindow] }

/** Only host apps have launchers. Even identical Wayland app ids describe independent windows. */
export function tasks(spaces: Workspaces, available: (app: AppName) => boolean): Task[] {
  const apps = pinned.map((app) => ({ app, label: app, windows: [] as TaskWindow[] }))
  const guests: Task[] = []
  const titles = new Map<string, number>()
  for (const view of spaces.taskWindows()) {
    const entry = { view, target: spaces.capture(view.id) }
    if (view.kind === WindowKind.Wayland) {
      const title = view.label.trim() || view.appId.trim() || 'Untitled window'
      const ordinal = (titles.get(title) ?? 0) + 1
      titles.set(title, ordinal)
      const source = ordinal === 1 ? 'Wayland' : 'Wayland window ' + ordinal
      guests.push({ label: source + ' · ' + title, windows: [entry] })
      continue
    }
    apps.find(({ app }) => matchesApp(view, app))?.windows.push(entry)
  }
  const shown: Task[] = apps.filter(({ app, windows }) => windows.length > 0 || available(app))
  return shown.concat(guests)
}

export function taskKey(task: Task) {
  if (task.app) return task.app
  return task.windows[0].target.key
}

const PRIMARY_BUTTON = 0

/** Let the window manager transfer focus on activation. Keyboard navigation still owns the button. */
export function preserveWindowFocus(event: Pick<MouseEvent, 'button' | 'preventDefault'>) {
  if (event.button === PRIMARY_BUTTON) event.preventDefault()
}

export function taskHint(spaces: Workspaces, task: Task) {
  if (task.windows.length > 1) return task.windows.length + ' windows'
  const view = task.windows[0]?.view
  if (!view) return
  const output = spaces.output()
  if (task.app && !view.minimized && view.workspaceId === output.activeWorkspaceId) return
  const desktop = desktopNumber(output.workspaces.findIndex((s) => s.id === view.workspaceId))
  return view.minimized ? desktop + ' · Minimized' : desktop
}

export function activateTask(
  spaces: Workspaces,
  { app, windows }: Task,
  open: (app: AppName, additional: boolean) => void,
  shift: boolean,
) {
  const additional = app === App.Terminal && shift
  if (app && (!windows.length || additional)) return open(app, additional)
  const output = spaces.current()
  const frame = spaces.currentFrame()
  const local = windows.filter(
    ({ target }) => frame.windows.get(target.id)?.workspaceId === output.activeWorkspaceId,
  )
  const candidates = local.length ? local : windows
  const active = candidates.findIndex(({ target }) => target.id === frame.focusedId)
  const next = candidates[(active + 1) % candidates.length]
  if (!next?.target.current()) return
  const { id } = next.target
  if (id === frame.focusedId && output.presentation !== Presentation.Single)
    return spaces.run({ kind: Op.ToggleState, id, state: WindowStateKey.Minimized })
  spaces.focus(id)
}
