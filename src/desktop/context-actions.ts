import {
  AppWindow,
  Expand,
  Folder,
  LockKeyhole,
  Maximize2,
  Minimize2,
  Palette,
  PanelBottom,
  PanelLeft,
  PanelRight,
  PanelsTopLeft,
  PanelTop,
  Search,
  SendHorizontal,
  Settings,
  Shrink,
  SquareTerminal,
  X,
  type LucideIcon,
} from '@lucide/solid'
import {
  ARRANGE_ENTRIES,
  ArrangeAction,
  WindowKind,
  WmCommandKind,
  WmShortcut,
  type ArrangeActionValue,
  type CatalogueEntry,
  type WindowView,
} from '../wm'
import { App, Panel, type AppName } from './contracts'
import { desktopNumber } from './actions'
import type { Desktop } from './shell'

export interface Choice {
  title: string
  icon: LucideIcon
  run(): void
  hint?: string
  separate?: boolean
}
export type Row = Choice | { halves: Choice[] }

/** Shell terminals need no app id. A guest's self-reported id never makes it a pinned app. */
export function matchesApp(w: Pick<WindowView, 'kind' | 'appId'>, app: AppName) {
  if (app === App.Terminal) return w.kind === WindowKind.Terminal
  return w.kind === WindowKind.App && w.appId === app
}

function command(
  d: Desktop,
  target: string | null,
  id: CatalogueEntry['id'],
  title: string,
  icon: LucideIcon,
): Choice {
  return {
    title,
    icon,
    hint: d.wm.keys.label(id) ?? undefined,
    run: () => d.wm.views.executeCommand(d.doc, id, target),
  }
}

function launchChoices(d: Desktop, app: AppName, separate = false): Choice[] {
  if (app === App.Terminal) {
    if (!d.wm.views.newTerminalAvailable) return []
    const entry = command(d, null, WmShortcut.NewTerminal, 'New terminal', SquareTerminal)
    return [{ ...entry, separate }]
  }
  const icon = app === App.Files ? Folder : AppWindow
  return [{ title: 'Open ' + app, icon, run: () => d.clients.open(app) }]
}

export function desktopChoices(d: Desktop): Choice[] {
  const launch = launchChoices(d, App.Terminal).concat(launchChoices(d, App.Files))
  return launch.concat([
    {
      title: 'Command bar',
      icon: Search,
      hint: d.shortcut,
      run: () => d.show(Panel.Commands),
      separate: launch.length > 0,
    },
    { title: 'Workspaces', icon: PanelsTopLeft, run: () => d.show(Panel.Workspaces) },
    { title: 'Change wallpaper', icon: Palette, run: () => d.appearance() },
    { title: 'Settings', icon: Settings, run: () => d.clients.open(App.Settings) },
    { title: 'Lock screen', icon: LockKeyhole, run: () => d.show(Panel.Lock), separate: true },
  ])
}

export function appChoices(d: Desktop, app: AppName): Choice[] {
  const output = d.spaces.current()
  const { windows } = d.wm.engine.frame.get()
  const matches = Array.from(output.liveWindowIds, (id) => windows.get(id)!).filter((w) =>
    matchesApp(w, app),
  )
  const focus: Choice[] = matches.map((w, index) => ({
    title: matches.length === 1 ? 'Focus window' : `Focus ${app} ${index + 1}`,
    hint: desktopNumber(output.workspaces.findIndex((space) => space.id === w.workspaceId)),
    icon: AppWindow,
    run: () => d.spaces.focus(w.id),
  }))
  if (!matches.length) return launchChoices(d, app)
  const choices = app === App.Terminal ? focus.concat(launchChoices(d, app, true)) : focus
  const [only] = matches
  if (matches.length === 1 && only?.workspaceId === output.activeWorkspaceId)
    choices.push({
      title: 'Close window',
      icon: X,
      run: () => d.spaces.run({ kind: WmCommandKind.Close, id: only.id }),
      separate: choices.length === focus.length,
    })
  return choices
}

const sides = new Map<ArrangeActionValue, LucideIcon>([
  [ArrangeAction.LeftHalf, PanelLeft],
  [ArrangeAction.RightHalf, PanelRight],
  [ArrangeAction.TopHalf, PanelTop],
  [ArrangeAction.BottomHalf, PanelBottom],
])

function snapChoices(d: Desktop, id: string): Choice[] {
  const halves: Choice[] = []
  for (const entry of ARRANGE_ENTRIES) {
    const icon = sides.get(entry.id)
    if (!icon || d.wm.engine.check(entry.command(id))) continue
    halves.push(command(d, id, entry.id, entry.title, icon))
  }
  return halves
}

export function windowChoices(d: Desktop, w: WindowView): Row[] {
  const rows: Row[] = matchesApp(w, App.Terminal) ? launchChoices(d, App.Terminal) : []
  const { id, maximized, fullscreen } = w
  const phone = d.spaces.phone()
  const halves = phone ? [] : snapChoices(d, id)
  if (halves.length) rows.push({ halves })
  for (const [index, space] of d.spaces.current().workspaces.entries()) {
    if (space.id === w.workspaceId) continue
    rows.push({
      title: 'Move to ' + desktopNumber(index),
      icon: SendHorizontal,
      run: () => {
        if (d.wm.engine.focusedId === id) d.spaces.move(id, space.id)
      },
    })
  }
  if (!phone && !fullscreen)
    rows.push(
      command(
        d,
        id,
        WmShortcut.ToggleMaximize,
        maximized ? 'Restore' : 'Maximize',
        maximized ? Minimize2 : Maximize2,
      ),
    )
  if (!phone)
    rows.push(
      command(
        d,
        id,
        WmShortcut.ToggleFullscreen,
        fullscreen ? 'Exit full screen' : 'Full screen',
        fullscreen ? Shrink : Expand,
      ),
    )
  rows.push(command(d, id, WmShortcut.CloseFocused, 'Close window', X))
  return rows
}
