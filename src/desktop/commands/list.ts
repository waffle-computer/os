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
  Preference: 'preference',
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

export const CommandGroup = {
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
type GroupName = (typeof CommandGroup)[keyof typeof CommandGroup]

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
  if (id === WmShortcut.NewTerminal) return CommandGroup.Apps
  if (id === WmShortcut.CycleLayout) return CommandGroup.Layout
  if (id === WmShortcut.ToggleOverview) return CommandGroup.Workspaces
  return CommandGroup.Window
})
const regions = new Set<CatalogueEntry['id']>([
  ArrangeAction.LeftHalf,
  ArrangeAction.RightHalf,
  ArrangeAction.TopHalf,
  ArrangeAction.BottomHalf,
  ArrangeAction.TopLeftQuarter,
  ArrangeAction.TopRightQuarter,
  ArrangeAction.BottomLeftQuarter,
  ArrangeAction.BottomRightQuarter,
  ArrangeAction.LeftThird,
  ArrangeAction.CenterThird,
  ArrangeAction.RightThird,
])

function keywords(id: CatalogueEntry['id']): string {
  if (regions.has(id)) return 'arrange snap resize'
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
    if (group === CommandGroup.Window && target === null) return
    const client = group === CommandGroup.Window ? target : null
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
  add(CommandGroup.Apps, CommandIcon.App, providers.apps)
  add(CommandGroup.Settings, CommandIcon.Preference, providers.settings)
  add(CommandGroup.Themes, CommandIcon.Theme, providers.themes)
  add(CommandGroup.System, CommandIcon.Lock, [{ title: 'Lock screen', run: providers.lock }])
  add(CommandGroup.Windows, CommandIcon.Window, providers.windows)
  add(CommandGroup.Workspaces, CommandIcon.Workspace, providers.workspaces)
  add(CommandGroup.Window, CommandIcon.Window)
  add(CommandGroup.Layout, CommandIcon.Layout, providers.layouts)
  return providers.files ? list.concat(fileCommands(providers.files)) : list
}

/** Files may arrive after the command panel already has a keyboard selection. */
export function fileCommands(files: readonly CommandItem[]): Command[] {
  return files.map((item) => ({
    ...item,
    group: CommandGroup.Files,
    icon: item.icon ?? CommandIcon.File,
  }))
}

const METADATA_WEIGHT = 0.8
const ALL_MATCHES = 0

/** Search all providers together, keeping title hits ahead of equally strong metadata hits. */
export function commandSearch(items: readonly Command[]) {
  const index = fuzzysort.snapshot(items, { keys: ['title', 'group', 'keywords', 'hint'] })
  return (text: string): readonly Command[] => {
    const query = text.trim()
    if (!query) return items
    return fuzzysort
      .go(query, index, {
        limit: ALL_MATCHES,
        threshold: 0,
        scoreFn: (match) => (match[0]?.score ? match.score : match.score * METADATA_WEIGHT),
      })
      .map((match) => match.obj)
  }
}
