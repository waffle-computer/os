import { WM_CATALOGUE, type HostedKeys } from '../wm'
import type { Platform } from '@shaulavo/hotkeys'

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

export function shortcuts(keys: HostedKeys) {
  const entries = [
    { title: 'Command bar', id: Shortcut.Palette },
    { title: 'Workspaces', id: Shortcut.Overview },
    { title: 'Previous workspace', id: Shortcut.Previous },
    { title: 'Next workspace', id: Shortcut.Next },
  ]
  return entries
    .map(({ title, id }) => ({ title, keys: keys.label(id) ?? '' }))
    .concat(
      WM_CATALOGUE.flatMap(({ id, title }) => {
        const binding = keys.label(id)
        return binding ? [{ title, keys: binding }] : []
      }),
    )
}
