import fuzzysort from 'fuzzysort'
import { CARD_LOOKS_TITLE } from '../../ui/shell/card-look'
import {
  ARRANGE_ENTRIES,
  requiresWindowLayout,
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
  Copy: 'copy',
  Path: 'path',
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
  Cards: CARD_LOOKS_TITLE,
  Files: 'Files',
  Programs: 'Programs',
} as const
type GroupName = (typeof CommandGroup)[keyof typeof CommandGroup]

export type CommandItem = {
  readonly title: string
  readonly keywords?: string
  readonly aliases?: readonly string[]
  readonly icon?: CommandIconValue
  /** A trusted thumbnail URL from the desktop's asset catalogue. */
  readonly image?: string
  readonly hint?: string | (() => string)
  available?(): boolean
} & (
  | { readonly selectPath: true; run(): string | undefined }
  | { readonly selectPath?: false; run(): void }
)

export type Command = CommandItem & {
  readonly group: GroupName
  readonly icon: CommandIconValue
  readonly command?: CatalogueEntry['id']
}

export interface CommandProviders {
  /** Snapshot this before the launcher layer takes focus. */
  readonly target: string | null
  execute(command: CatalogueEntry['id'], target: string | null): void
  lock?(): void
  readonly apps?: readonly CommandItem[]
  readonly files?: readonly CommandItem[]
  readonly programs?: readonly CommandItem[]
  readonly settings?: readonly CommandItem[]
  readonly layouts?: readonly CommandItem[]
  readonly cards?: readonly CommandItem[]
  readonly themes?: readonly CommandItem[]
  readonly actions?: readonly CommandItem[]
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

/** One snapshot per opening. The shell keeps the layer open only to select a path. */
export function commandList(providers: CommandProviders): readonly Command[] {
  const { target, execute } = providers
  const list: Command[] = []
  function add(group: GroupName, icon: CommandIconValue, items: readonly CommandItem[] = []) {
    for (const item of items) list.push({ ...item, group, icon: item.icon ?? icon })
    if (group === CommandGroup.Window && target === null) return
    const client = group === CommandGroup.Window ? target : null
    for (const { id, title } of catalogue.get(group) ?? []) {
      if (providers.cards && requiresWindowLayout(id)) continue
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
  if (providers.actions?.length) add(CommandGroup.System, CommandIcon.Settings, providers.actions)
  if (providers.lock)
    add(CommandGroup.System, CommandIcon.Lock, [{ title: 'Lock screen', run: providers.lock }])
  add(CommandGroup.Windows, CommandIcon.Window, providers.windows)
  add(CommandGroup.Workspaces, CommandIcon.Workspace, providers.workspaces)
  add(CommandGroup.Window, CommandIcon.Window)
  if (providers.cards) add(CommandGroup.Cards, CommandIcon.Overview, providers.cards)
  else add(CommandGroup.Layout, CommandIcon.Layout, providers.layouts)
  add(CommandGroup.Files, CommandIcon.File, providers.files)
  add(CommandGroup.Programs, CommandIcon.Copy, providers.programs)
  return list
}

const METADATA_WEIGHT = 0.8
const ALL_MATCHES = 0
const NO_MATCH = 0
const NAME_KEY = 1

function groupOrNames(item: Command) {
  if (item.group !== CommandGroup.Programs) return item.group
  return item.aliases?.map((path) => path.slice(path.lastIndexOf('/') + 1)).join(' ')
}

export function commandHint(item: Command) {
  return typeof item.hint === 'function' ? item.hint() : item.hint
}

export function suggestion(item: Command) {
  return item.group !== CommandGroup.Programs && item.group !== CommandGroup.Files
}

function searchIndex(items: readonly Command[]) {
  return fuzzysort.snapshot(items, {
    keys: ['title', groupOrNames, (item) => item.aliases?.join(' ') ?? item.keywords, commandHint],
  })
}

/** Search all providers together, keeping title hits ahead of equally strong metadata hits. */
export function commandSearch(items: readonly Command[]) {
  let defaults: readonly Command[] | undefined
  let index: ReturnType<typeof searchIndex> | undefined
  return (text: string): readonly Command[] => {
    const query = text.trim()
    if (!query) return (defaults ??= items.every(suggestion) ? items : items.filter(suggestion))
    index ??= searchIndex(items)
    const path = query.includes('/')
    return fuzzysort
      .go(query, index, {
        limit: ALL_MATCHES,
        threshold: 0,
        scoreFn: (match) => {
          if (match[0]?.score) return match.score
          // Shared directories such as /usr/bin would otherwise match nearly every program.
          if (!path && match.obj.group === CommandGroup.Programs && !match[NAME_KEY]?.score)
            return NO_MATCH
          return match.score * METADATA_WEIGHT
        },
      })
      .map((match) => match.obj)
  }
}
