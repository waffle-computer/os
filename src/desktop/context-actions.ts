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
  Shrink,
  SquareTerminal,
  X,
  Settings,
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

function newTerminal(d: Desktop) {
  return command(d, null, WmShortcut.NewTerminal, 'New terminal', SquareTerminal)
}

export function desktopChoices(d: Desktop): Choice[] {
  return [
    newTerminal(d),
    { title: 'Open Files', icon: Folder, run: () => d.clients.open(App.Files) },
    {
      title: 'Command bar',
      icon: Search,
      hint: d.shortcut,
      run: () => d.show(Panel.Commands),
      separate: true,
    },
    { title: 'Workspaces', icon: PanelsTopLeft, run: () => d.show(Panel.Workspaces) },
    { title: 'Change wallpaper', icon: Palette, run: () => d.appearance() },
    { title: 'Settings', icon: Settings, run: () => d.clients.open(App.Settings) },
    { title: 'Lock screen', icon: LockKeyhole, run: () => d.show(Panel.Lock), separate: true },
  ]
}

export function appChoices(d: Desktop, app: AppName): Choice[] {
  const output = d.spaces.current()
  const { windows } = d.wm.engine.frame.get()
  const matches = Array.from(output.liveWindowIds, (id) => windows.get(id)!).filter(
    (w) => w.appId === app && w.kind !== WindowKind.Wayland,
  )
  const choices: Choice[] = matches.map((w, index) => ({
    title: matches.length === 1 ? 'Focus window' : `Focus ${app} ${index + 1}`,
    hint: desktopNumber(output.workspaces.findIndex((space) => space.id === w.workspaceId)),
    icon: AppWindow,
    run: () => d.spaces.focus(w.id),
  }))
  if (app === App.Terminal) choices.push({ ...newTerminal(d), separate: matches.length > 0 })
  if (!choices.length)
    choices.push({ title: 'Open ' + app, icon: AppWindow, run: () => d.clients.open(app) })
  const [only] = matches
  if (matches.length === 1 && only?.workspaceId === output.activeWorkspaceId)
    choices.push({
      title: 'Close window',
      icon: X,
      run: () => d.spaces.run({ kind: WmCommandKind.Close, id: only.id }),
      separate: app !== App.Terminal,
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
  const rows: Row[] = []
  const { id, maximized, fullscreen } = w
  if (w.kind === WindowKind.Terminal) rows.push(newTerminal(d))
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
