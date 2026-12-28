import type { LucideIcon } from '@lucide/solid'
import AppWindow from '@lucide/solid/icons/app-window'
import Expand from '@lucide/solid/icons/expand'
import Folder from '@lucide/solid/icons/folder'
import LockKeyhole from '@lucide/solid/icons/lock-keyhole'
import Maximize2 from '@lucide/solid/icons/maximize-2'
import Minimize2 from '@lucide/solid/icons/minimize-2'
import Palette from '@lucide/solid/icons/palette'
import PanelBottom from '@lucide/solid/icons/panel-bottom'
import PanelLeft from '@lucide/solid/icons/panel-left'
import PanelRight from '@lucide/solid/icons/panel-right'
import PanelTop from '@lucide/solid/icons/panel-top'
import PanelsTopLeft from '@lucide/solid/icons/panels-top-left'
import Search from '@lucide/solid/icons/search'
import SendHorizontal from '@lucide/solid/icons/send-horizontal'
import Settings from '@lucide/solid/icons/settings'
import Shrink from '@lucide/solid/icons/shrink'
import SquareTerminal from '@lucide/solid/icons/square-terminal'
import X from '@lucide/solid/icons/x'
import {
  ARRANGE_ENTRIES,
  ArrangeAction,
  WmShortcut,
  type ArrangeActionValue,
  type CatalogueEntry,
  type WindowView,
} from '../wm'
import { App, matchesApp, Panel, type AppName } from './contracts'
import { desktopNumber } from './actions'
import type { Desktop } from './shell'
import type { Task } from './tasks'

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

function launchChoices(d: Desktop, app: AppName, separate = false): Choice[] {
  if (app === App.Terminal) {
    if (!d.services.canOpenTerminal()) return []
    const entry = command(d, null, WmShortcut.NewTerminal, 'New terminal', SquareTerminal)
    const run = () => {
      if (d.services.canOpenTerminal()) entry.run()
    }
    return [{ ...entry, separate, run }]
  }
  const files = app === App.Files ? d.services.files() : undefined
  if (app === App.Files ? !files : !d.clients.available(app)) return []
  const run = () => {
    if (files && files !== d.services.files()) return
    d.clients.open(app)
  }
  const icon = app === App.Files ? Folder : AppWindow
  return [{ title: 'Open ' + app, icon, run }]
}

export function desktopChoices(d: Desktop): Choice[] {
  const launch = launchChoices(d, App.Terminal).concat(launchChoices(d, App.Files))
  const common = launch.concat([
    {
      title: 'Command bar',
      icon: Search,
      hint: d.shortcut,
      run: () => d.show(Panel.Commands),
      separate: launch.length > 0,
    },
    { title: 'Workspaces', icon: PanelsTopLeft, run: () => d.show(Panel.Workspaces) },
  ])
  if (!d.spaces.primary) return common
  return common.concat([
    { title: 'Change wallpaper', icon: Palette, run: () => d.appearance() },
    { title: 'Settings', icon: Settings, run: () => d.clients.open(App.Settings) },
    { title: 'Lock screen', icon: LockKeyhole, run: () => d.show(Panel.Lock), separate: true },
  ])
}

export function taskChoices(d: Desktop, { app, windows }: Task): Choice[] {
  const output = d.spaces.current()
  if (app && !windows.length) return launchChoices(d, app)
  const focus: Choice[] = windows.map(({ view, target }, index) => ({
    title: windows.length === 1 ? 'Focus window' : `Focus ${app} ${index + 1}`,
    hint: desktopNumber(output.workspaces.findIndex((space) => space.id === view.workspaceId)),
    icon: AppWindow,
    run: () => d.spaces.focus(target),
  }))
  const choices = app === App.Terminal ? focus.concat(launchChoices(d, app, true)) : focus
  const [only] = windows
  if (only && windows.length === 1 && (!app || only.view.workspaceId === output.activeWorkspaceId))
    choices.push({
      title: 'Close window',
      icon: X,
      run: () => d.spaces.close(only.target),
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
