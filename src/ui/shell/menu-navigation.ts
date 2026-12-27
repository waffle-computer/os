import type { CommandHandler, KeymapEntry } from '@shaulavo/hotkeys'
import type { HostedKeys, KeyScopeOptions } from '../../wm'

export const MENU_ITEM_TAB_INDEX = -1

export const LauncherCommand = {
  Next: 'launcher.next',
  Prev: 'launcher.prev',
  First: 'launcher.first',
  Last: 'launcher.last',
  Dismiss: 'launcher.dismiss',
} as const

const context = 'Launcher'
const movement: readonly KeymapEntry[] = [
  { keys: 'ArrowDown', command: LauncherCommand.Next, context },
  { keys: 'ArrowUp', command: LauncherCommand.Prev, context },
  { keys: 'Home', command: LauncherCommand.First, context },
  { keys: 'End', command: LauncherCommand.Last, context },
]
const dismissal: readonly KeymapEntry[] = [
  { keys: 'Tab', command: LauncherCommand.Dismiss, context },
  { keys: 'Shift+Tab', command: LauncherCommand.Dismiss, context },
  // The main window manager handles Escape first. Other documents have no layer stack.
  { keys: 'Escape', command: LauncherCommand.Dismiss, context },
]

/** A custom launcher can also contain a search field or buttons the host hasn't bound. */
export function menuKeys(enabled: () => readonly HTMLButtonElement[]): KeyScopeOptions {
  const move =
    (next: (index: number, count: number) => number): CommandHandler<KeyboardEvent> =>
    ({ source }) => {
      const items = enabled()
      const index = items.findIndex((item) => item === source?.target)
      if (index < 0) return false
      items.at(next(index, items.length))?.focus()
    }
  return {
    context,
    bindings: movement,
    commands: {
      [LauncherCommand.Next]: move((index, count) => (index + 1) % count),
      [LauncherCommand.Prev]: move((index) => index - 1),
      [LauncherCommand.First]: move(() => 0),
      [LauncherCommand.Last]: move(() => -1),
    },
  }
}

/** Bind a mounted menu for one opening. Its items can change as actions become available. */
export function bindMenuNavigation(
  keys: Pick<HostedKeys, 'scope'>,
  menu: HTMLElement,
  dismiss: () => void,
  signal?: AbortSignal,
) {
  const enabled = () =>
    Array.from(menu.querySelectorAll<HTMLButtonElement>('button[role^="menuitem"]:enabled')).filter(
      (item) => !item.closest('[hidden], [inert], [aria-disabled="true"]'),
    )
  const navigation = menuKeys(enabled)
  const scope = keys.scope(
    menu,
    {
      context,
      bindings: navigation.bindings.concat(dismissal),
      commands: { ...navigation.commands, [LauncherCommand.Dismiss]: dismiss },
    },
    signal,
  )
  enabled()[0]?.focus({ preventScroll: true })
  return scope.dispose
}
