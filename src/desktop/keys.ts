import type { Platform } from '@shaulavo/hotkeys'
import { ArrangeAction, WmShortcut, type CatalogueEntry, type HostedKeys } from '../wm'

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
  const bindings = [
    { keys: apple ? 'Meta+[KeyP]' : 'Alt+Shift+[KeyK]', command: Shortcut.Palette },
    { keys: arrows + '[ArrowLeft]', command: Shortcut.Previous },
    { keys: arrows + '[ArrowRight]', command: Shortcut.Next },
    { keys: arrows + '[ArrowUp]', command: Shortcut.Overview },
  ]
  keys.scope(
    root,
    {
      bindings,
      commands: {
        [Shortcut.Palette]: () => actions.commands(),
        [Shortcut.Previous]: () => actions.step(-1),
        [Shortcut.Next]: () => actions.step(1),
        [Shortcut.Overview]: () => actions.workspaces(),
      },
    },
    signal,
  )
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

const glyphs = new Map([
  ['ArrowLeft', '←'],
  ['ArrowRight', '→'],
  ['ArrowUp', '↑'],
  ['ArrowDown', '↓'],
  ['Minus', '−'],
  ['-', '−'],
  ['Equal', '='],
  ['Left Bracket', '['],
  ['Right Bracket', ']'],
  ['Enter', '↵'],
])

// A trailing + is a key. Spaces separate Mac modifiers, but belong to names like "Left Bracket".
const keySeparator = /\+(?=.)|(?<=[⌃⌥⇧⌘]) /u

function keycaps(label: string) {
  return label.split(keySeparator).map((key) => glyphs.get(key) ?? key)
}

function shortcutRow(keys: HostedKeys, [title, ...ids]: GuideEntry) {
  const labels = ids.flatMap((id) => keys.label(id) ?? [])
  const [first, ...rest] = labels.map(keycaps)
  if (!first) return []
  const modifiers = first.slice(0, -1)
  const shared = rest.every(
    (chord) => chord.length === first.length && modifiers.every((key, i) => key === chord[i]),
  )
  const alternatives = shared ? rest.map((chord) => chord.slice(-1)) : rest
  return [{ title, label: labels.join(' or '), chords: [first].concat(alternatives) }]
}

/** Show common modifiers once, keeping the complete hosted labels for screen readers. */
export function shortcuts(keys: HostedKeys, canOpenTerminal = true) {
  return groups
    .map(({ name, rows }) => ({
      name,
      rows: rows.flatMap((row) => {
        if (row[1] === WmShortcut.NewTerminal && !canOpenTerminal) return []
        return shortcutRow(keys, row)
      }),
    }))
    .filter((group) => group.rows.length > 0)
}
