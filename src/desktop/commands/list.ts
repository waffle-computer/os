import fuzzysort from 'fuzzysort'
import {
  ARRANGE_ENTRIES,
  WM_CATALOGUE,
  ArrangeAction,
  WmShortcut,
  type CatalogueEntry,
} from '../../wm'

export const CommandIcon = {
  Files: 'files',
  Settings: 'settings',
  Terminal: 'terminal',
  Editor: 'editor',
  Folder: 'folder',
  File: 'file',
  App: 'app',
  Window: 'window',
  Workspace: 'workspace',
  Move: 'move',
  Add: 'add',
  Overview: 'overview',
  Theme: 'theme',
  Layout: 'layout',
  Floating: 'floating',
  Tiling: 'tiling',
  Scrolling: 'scrolling',
  Lock: 'lock',
} as const
export type CommandIconValue = (typeof CommandIcon)[keyof typeof CommandIcon]

const Group = {
  Apps: 'Applications',
  Settings: 'Settings',
  Themes: 'Themes',
  System: 'System',
  Windows: 'Open windows',
  Workspaces: 'Workspaces',
  Window: 'Window',
  Layout: 'Layout',
  Files: 'Files',
} as const
type GroupName = (typeof Group)[keyof typeof Group]

export interface CommandItem {
  readonly title: string
  readonly keywords?: string
  readonly icon?: CommandIconValue
  /** A trusted thumbnail URL from the desktop's asset catalogue. */
  readonly image?: string
  readonly hint?: string
  run(): void
}

export interface Command extends CommandItem {
  readonly group: GroupName
  readonly icon: CommandIconValue
  readonly command?: CatalogueEntry['id']
}

export interface CommandProviders {
  /** Snapshot this before the launcher layer takes focus. */
  readonly target: string | null
  execute(command: CatalogueEntry['id'], target: string | null): void
  lock(): void
  readonly apps?: readonly CommandItem[]
  readonly files?: readonly CommandItem[]
  readonly settings?: readonly CommandItem[]
  readonly layouts?: readonly CommandItem[]
  readonly themes?: readonly CommandItem[]
  readonly workspaces?: readonly CommandItem[]
  readonly windows?: readonly CommandItem[]
}

const arrangeIds = new Set<CatalogueEntry['id']>(ARRANGE_ENTRIES.map((entry) => entry.id))

const catalogue = Map.groupBy<GroupName, CatalogueEntry>(WM_CATALOGUE, ({ id }) => {
  if (id === WmShortcut.NewTerminal) return Group.Apps
  if (id === WmShortcut.CycleLayout) return Group.Layout
  if (id === WmShortcut.ToggleOverview) return Group.Workspaces
  return Group.Window
})
const halves = new Set<CatalogueEntry['id']>([
  ArrangeAction.LeftHalf,
  ArrangeAction.RightHalf,
  ArrangeAction.TopHalf,
  ArrangeAction.BottomHalf,
])

function keywords(id: CatalogueEntry['id']): string {
  if (halves.has(id)) return 'arrange snap resize'
  if (arrangeIds.has(id)) return 'arrange resize'
  if (id === WmShortcut.NewTerminal) return 'shell'
  if (id === WmShortcut.ToggleOverview) return 'desktops switch apps'
  return ''
}

/** One snapshot per opening. Only the shell dismisses the layer and then invokes run. */
export function commandList(providers: CommandProviders): readonly Command[] {
  const { target, execute } = providers
  const list: Command[] = []
  function add(group: GroupName, icon: CommandIconValue, items: readonly CommandItem[] = []) {
    for (const item of items) list.push({ ...item, group, icon: item.icon ?? icon })
    if (group === Group.Window && target === null) return
    const client = group === Group.Window ? target : null
    for (const { id, title } of catalogue.get(group) ?? []) {
      list.push({
        group,
        title,
        icon,
        command: id,
        keywords: keywords(id),
        run: () => execute(id, client),
      })
    }
  }
  add(Group.Apps, CommandIcon.App, providers.apps)
  add(Group.Settings, CommandIcon.Settings, providers.settings)
  add(Group.Themes, CommandIcon.Theme, providers.themes)
  add(Group.System, CommandIcon.Lock, [{ title: 'Lock screen', run: providers.lock }])
  add(Group.Windows, CommandIcon.Window, providers.windows)
  add(Group.Workspaces, CommandIcon.Workspace, providers.workspaces)
  add(Group.Window, CommandIcon.Window)
  add(Group.Layout, CommandIcon.Layout, providers.layouts)
  add(Group.Files, CommandIcon.File, providers.files)
  return list
}

/** Search all providers together, keeping title hits ahead of equally strong metadata hits. */
export function commandSearch(items: readonly Command[]) {
  const index = fuzzysort.snapshot(items, { keys: ['title', 'group', 'keywords', 'hint'] })
  return (text: string): readonly Command[] => {
    const query = text.trim()
    if (!query) return items
    return fuzzysort
      .go(query, index, {
        limit: 0,
        threshold: 0,
        scoreFn: (match) => (match[0]?.score ? match.score : match.score * 0.8),
      })
      .map((match) => match.obj)
  }
}
