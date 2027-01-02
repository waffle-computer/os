import type { Platform } from '@shaulavo/hotkeys'
import {
  ArrangeAction,
  requiresWindowLayout,
  WmShortcut,
  type CatalogueEntry,
  type HostedKeys,
} from '../wm'
import { fileShortcuts } from './files/shortcuts'

export const Shortcut = {
  Palette: 'desktop.palette',
  Previous: 'desktop.previous',
  Next: 'desktop.next',
  Overview: 'desktop.overview',
} as const

interface Actions {
  commands(): void
  step(delta: -1 | 1): void
  workspaces(): void
}

export function bindDesktopKeys(
  root: HTMLElement,
  keys: HostedKeys,
  platform: Platform,
  actions: Actions,
  signal: AbortSignal,
) {
  const apple = platform === 'mac'
  const arrows = apple ? 'Ctrl+Meta+' : 'Ctrl+Alt+'
  const files = fileShortcuts(root.ownerDocument)
  const palette = { keys: apple ? 'Meta+[KeyP]' : 'Alt+Shift+[KeyK]', command: Shortcut.Palette }
  // Hosted scopes are siblings. Only the palette toggle belongs in both panels and the desktop.
  const scope: HostedKeys['scope'] = (element, options, lifetime = signal) =>
    keys.scope(
      element,
      {
        ...options,
        bindings: options.bindings.concat(palette),
        commands: {
          ...options.commands,
          [Shortcut.Palette]: ({ input }) => {
            if (!input?.repeat) actions.commands()
          },
        },
      },
      lifetime,
    )
  const bindings = [
    { keys: arrows + '[ArrowLeft]', command: Shortcut.Previous },
    { keys: arrows + '[ArrowRight]', command: Shortcut.Next },
    { keys: arrows + '[ArrowUp]', command: Shortcut.Overview },
  ]
  scope(root, {
    bindings: files.bindings.concat(bindings),
    readContext: files.readContext,
    commands: {
      ...files.commands,
      [Shortcut.Previous]: () => actions.step(-1),
      [Shortcut.Next]: () => actions.step(1),
      [Shortcut.Overview]: () => actions.workspaces(),
    },
  })
  return { scope, label: (command: string) => keys.label(command), bindFileItem: files.attach }
}

type CommandId = (typeof Shortcut)[keyof typeof Shortcut] | CatalogueEntry['id']
type GuideEntry = readonly [title: string, command: CommandId, ...alternatives: CommandId[]]

const groups = [
  {
    name: 'Desktop',
    rows: [
      ['Command bar', Shortcut.Palette],
      ['Show workspaces', Shortcut.Overview],
      ['Switch workspace', Shortcut.Previous, Shortcut.Next],
      ['Next layout', WmShortcut.CycleLayout],
    ],
  },
  {
    name: 'Windows',
    rows: [
      ['New terminal', WmShortcut.NewTerminal],
      ['Close window', WmShortcut.CloseFocused],
      ['Previous or next window', WmShortcut.FocusPrev, WmShortcut.FocusNext],
      ['Maximize or restore', WmShortcut.ToggleMaximize],
      ['Full screen', WmShortcut.ToggleFullscreen],
      ['App overview', WmShortcut.ToggleOverview],
    ],
  },
  {
    name: 'Move and resize',
    rows: [
      [
        'Move window',
        ArrangeAction.StepLeft,
        ArrangeAction.StepRight,
        ArrangeAction.StepUp,
        ArrangeAction.StepDown,
      ],
      ['Change width', ArrangeAction.Narrower, ArrangeAction.Wider],
      ['Change height', ArrangeAction.Shorter, ArrangeAction.Taller],
    ],
  },
] as const

function shortcutRow(keys: HostedKeys, [title, ...ids]: GuideEntry) {
  const bindings = ids.flatMap((id) => keys.keycaps(id) ?? [])
  const strokes = bindings.flatMap((binding) =>
    binding.strokes.map((parts, index) => ({ parts, continuation: index > 0 })),
  )
  const [first, ...rest] = strokes
  if (!first) return []
  const modifiers = first.parts.slice(0, -1)
  const shared = rest.every(
    ({ parts, continuation }) =>
      !continuation &&
      parts.length === first.parts.length &&
      modifiers.every((key, i) => key === parts[i]),
  )
  if (shared) {
    for (const stroke of rest) stroke.parts = stroke.parts.slice(-1)
  }
  const label = bindings.map((binding) => binding.label).join(' or ')
  return [{ title, label, strokes }]
}

/** Show common modifiers once, keeping the complete hosted labels for screen readers. */
export function shortcuts(keys: HostedKeys, canOpenTerminal = true, phone = false) {
  return groups
    .map(({ name, rows }) => ({
      name,
      rows: rows.flatMap((row) => {
        if (row[1] === WmShortcut.NewTerminal && !canOpenTerminal) return []
        if (phone && requiresWindowLayout(row[1])) return []
        return shortcutRow(keys, row)
      }),
    }))
    .filter((group) => group.rows.length > 0)
}
