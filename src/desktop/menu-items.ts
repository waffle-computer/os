import { SetTheme } from './preferences/theme-command'
import { createMemo, createSignal, from } from 'solid-js'
import { CARD_LOOK_LABELS } from '../ui/shell/card-look'
import { appIcons } from './icons'
import {
  commandList,
  CommandGroup,
  CommandIcon,
  type CommandItem,
  type Command,
} from './commands/list'
import { layoutTitles, desktopNumber, layouts, type WindowTarget } from './actions'
import { App, Panel } from './contracts'
import { SettingsPage } from './settings'
import type { Desktop } from './shell'
import type { InstalledProgram } from './programs'
import { ARRANGE_ENTRIES, CardLook, Presentation, WmShortcut } from '../wm'
import type { FilesModel } from './files/model'
import { type FileEntry, Kind } from '../session/home/files'

function workspaces(d: Desktop, target: WindowTarget | undefined, current: () => boolean) {
  const { spaces } = d
  const { activeWorkspaceId, workspaces, presentation } = spaces.current()
  const options: CommandItem[] = [
    {
      title: 'New workspace',
      icon: CommandIcon.Add,
      run: () => spaces.add(),
    },
  ]
  if (presentation === Presentation.Single)
    options.push({
      title: 'All workspaces',
      run: () => {
        if (current()) d.show(Panel.Workspaces)
      },
    })
  for (const [i, s] of workspaces.entries()) {
    const name = desktopNumber(i)
    options.push({
      title: 'Switch to ' + name,
      keywords: 'workspace',
      run: () => spaces.select(s.id),
    })
    if (!target || s.id === activeWorkspaceId) continue
    options.push({
      title: 'Move to ' + name,
      keywords: 'workspace window',
      icon: CommandIcon.Move,
      run: () => {
        if (target.current() && d.wm.engine.focusedId === target.id) spaces.move(target.id, s.id)
      },
    })
  }
  return options
}

function registeredItems(d: Desktop) {
  const themes: CommandItem[] = []
  const actions: CommandItem[] = []
  const { commands, dispatch, prefs } = d.services
  for (const choice of commands.catalogue.choices(dispatch)) {
    const theme = choice.id === SetTheme.id
    const group = theme ? themes : actions
    group.push({
      title: choice.title,
      image: choice.image,
      keywords: choice.keywords,
      hint: theme && prefs.theme.name === choice.title ? 'Current' : '',
      available: choice.available,
      run: () =>
        d.perform(
          Promise.resolve(choice.run()).then((result) => {
            if (!result.ok) d.notice(result.error)
          }),
        ),
    })
  }
  return { themes, actions }
}

function programItem(
  d: Desktop,
  { name, path, aliases, showPath, copyPath }: InstalledProgram,
): CommandItem {
  const item = { title: name, hint: path, aliases }
  if (!copyPath) return { ...item, icon: CommandIcon.Path, selectPath: true, run: showPath }
  return {
    ...item,
    run: () =>
      d.perform(
        copyPath().then((copied) => {
          if (copied) d.notice('Copied ' + path)
        }),
      ),
  }
}

export function menuItems(d: Desktop, target: string | null) {
  const { wm, spaces, clients } = d
  const output = spaces.current()
  const layout = createMemo(() => spaces.output()?.layout)
  const phone = output.presentation === Presentation.Single
  // A new WM frame may already exist before the presenter has dismissed the old list.
  const current = () =>
    !d.signal.aborted &&
    !wm.isOpen(Panel.Lock) &&
    spaces.current().presentation === output.presentation
  const windows = wm.engine.frame.get().windows
  const selected = target === null ? undefined : spaces.capture(target)
  const list = commandList({
    target,
    execute: (id, windowId) => {
      if (!current() || (windowId !== null && !selected?.current())) return
      wm.views.executeCommand(d.doc, id, windowId)
    },
    lock: spaces.primary ? () => d.show(Panel.Lock) : undefined,
    apps: [App.Files, App.Settings, App.Editor, App.Terminal].map((app) => ({
      title: app,
      icon: CommandIcon[app],
      image: appIcons[app],
      available: createMemo(() => clients.available(app)),
      run: () => clients.open(app),
    })),
    settings: (spaces.primary ? Object.values(SettingsPage) : []).map((page) => ({
      title: page,
      run: () => clients.openSettings(page),
      keywords: page === SettingsPage.Appearance ? 'wallpaper opacity blur' : '',
    })),
    cards: phone
      ? Object.values(CardLook).map((look) => ({
          title: CARD_LOOK_LABELS[look],
          keywords: 'phone cards app overview',
          hint: d.services.cards.current() === look ? 'Current' : '',
          run: () => d.services.cards.choose(look),
        }))
      : undefined,
    layouts: layouts.map((mode) => ({
      title: layoutTitles[mode],
      hint: () => (layout() === mode ? 'Current' : ''),
      run: () => {
        if (current()) wm.setLayout(mode, output.id)
      },
    })),
    workspaces: workspaces(d, selected, current),
    programs: d.services.programs?.().map((program) => programItem(d, program)),
    windows: Array.from(output.liveWindowIds, (id) => {
      const w = windows.get(id)!
      const window = spaces.capture(id)
      return {
        title: 'Focus ' + w.label,
        run: () => spaces.focus(window),
        hint: desktopNumber(output.workspaces.findIndex((s) => s.id === w.workspaceId)),
      }
    }),
    ...(spaces.primary ? registeredItems(d) : undefined),
  })
  const commands = createMemo(() => {
    // Recheck the same captured actions when the layout changes under the open launcher.
    layout()
    const unavailable = new Set<string>()
    if (!d.services.canOpenTerminal()) unavailable.add(WmShortcut.NewTerminal)
    if (!spaces.primary) unavailable.add(WmShortcut.ToggleOverview)
    for (const item of ARRANGE_ENTRIES) {
      if (target && wm.engine.check(item.command(target))) unavailable.add(item.id)
    }
    return list.filter((item) =>
      item.command ? !unavailable.has(item.command) : item.available?.() !== false,
    )
  })
  const [searching, searchFiles] = createSignal(false)
  const files = createMemo(() => {
    const model = spaces.primary && searching() && d.services.files()
    if (!model) return []
    return from<readonly Command[]>((publish) => {
      // Keep commands available while Home is still being read.
      publish([])
      return followFileItems(d, model, publish)
    })
  })
  const items = createMemo(() => (files().length ? commands().concat(files()) : commands()))
  return { items, searchFiles }
}

type FileCommand = Command & Pick<FileEntry, 'ino'>

function followFileItems(d: Desktop, model: FilesModel, publish: (files: Command[]) => void) {
  // The panel and its keyboard selection both use command identity.
  let rows = new Map<string, FileCommand>()
  function row({ name, path, kind, ino }: FileEntry): FileCommand {
    const icon = kind === Kind.Directory ? CommandIcon.Folder : CommandIcon.File
    const existing = rows.get(path)
    if (existing?.ino === ino && existing.icon === icon) return existing
    return {
      group: CommandGroup.Files,
      title: name,
      icon,
      ino,
      hint: path,
      run() {
        if (d.signal.aborted || d.services.files() !== model || rows.get(path) !== this) return
        d.clients.openPath(path)
      },
    }
  }
  return model.followSearch((entries) => {
    if (d.signal.aborted || d.services.files() !== model) return
    if (!entries) d.notice('Files are unavailable')
    const next = new Map<string, FileCommand>()
    for (const entry of entries ?? []) next.set(entry.path, row(entry))
    rows = next
    publish(Array.from(rows.values()))
  })
}
