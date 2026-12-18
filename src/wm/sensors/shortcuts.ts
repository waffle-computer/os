import {
  compileKeymap,
  createBrowserDispatcher,
  detectPlatform,
  formatForDisplay,
  type BrowserDispatcher,
  type HostedBrowserDispatcher,
  type HostedFocusNode,
  type KeymapEntry,
  type Platform,
} from '@shaulavo/hotkeys'
import { ShellMode, type ShellModeValue } from '../engine/model'

/** Commands the window manager binds. Names are namespaced so other owners' never collide. */
export const WmShortcut = {
  NewTerminal: 'wm.new-terminal',
  CloseFocused: 'wm.close-focused',
  FocusPrev: 'wm.focus-prev',
  FocusNext: 'wm.focus-next',
  CycleLayout: 'wm.cycle-layout',
  ToggleMaximize: 'wm.toggle-maximize',
  ToggleFullscreen: 'wm.toggle-fullscreen',
  ToggleConsole: 'wm.toggle-console',
  /** The phone overview of app cards. */
  ToggleOverview: 'wm.toggle-overview',
  /** Move the overview's focused card one place along the strip. */
  MoveCardLeft: 'wm.move-card-left',
  MoveCardRight: 'wm.move-card-right',
} as const

export type WmShortcutValue = (typeof WmShortcut)[keyof typeof WmShortcut]

/** The shell mode's context, at the root of every document's focus tree. */
export const WmKeyContext = {
  Desktop: 'Desktop',
  Console: 'Console',
} as const

export type WmKeyContextValue = (typeof WmKeyContext)[keyof typeof WmKeyContext]

export const SHELL_KEY_CONTEXT: Readonly<Record<ShellModeValue, WmKeyContextValue>> = {
  [ShellMode.Desktop]: WmKeyContext.Desktop,
  [ShellMode.Console]: WmKeyContext.Console,
}

/**
 * Window manager chords: explicit Alt+Shift on physical keys, so browser Ctrl/Meta shortcuts,
 * Alt+Arrow navigation and readline Alt bindings stay with the page and the terminal. Console
 * mode keeps focus stepping and close; it has no layouts, terminal windows or console panel.
 */
const WM_KEYMAP: readonly KeymapEntry[] = [
  { keys: 'Alt+Shift+[KeyH]', command: WmShortcut.FocusPrev },
  { keys: 'Alt+Shift+[KeyL]', command: WmShortcut.FocusNext },
  { keys: 'Alt+Shift+[KeyQ]', command: WmShortcut.CloseFocused },
  { keys: 'Alt+Shift+[Enter]', command: WmShortcut.NewTerminal, context: WmKeyContext.Desktop },
  { keys: 'Alt+Shift+[Space]', command: WmShortcut.CycleLayout, context: WmKeyContext.Desktop },
  { keys: 'Alt+Shift+[KeyM]', command: WmShortcut.ToggleMaximize, context: WmKeyContext.Desktop },
  {
    keys: 'Alt+Shift+[KeyF]',
    command: WmShortcut.ToggleFullscreen,
    context: WmKeyContext.Desktop,
  },
  { keys: 'Alt+Shift+[KeyC]', command: WmShortcut.ToggleConsole, context: WmKeyContext.Desktop },
  {
    keys: 'Alt+Shift+[KeyO]',
    command: WmShortcut.ToggleOverview,
    context: WmKeyContext.Desktop,
  },
  { keys: 'Alt+Shift+[Comma]', command: WmShortcut.MoveCardLeft, context: WmKeyContext.Desktop },
  { keys: 'Alt+Shift+[Period]', command: WmShortcut.MoveCardRight, context: WmKeyContext.Desktop },
]

/**
 * What layers above the window manager (the shell, a skin) bind keys through: one document's
 * focus tree and the shared keymap. Scopes are focus nodes under `root`, attached to their
 * elements; the keyboard router offers them every key after IME, Pointer Lock and Escape.
 */
export interface HostedKeys {
  readonly dispatcher: HostedBrowserDispatcher
  /** The window manager's node, whose context is the shell mode. */
  readonly root: HostedFocusNode
  /** Adds bindings after the window manager's; returns their removal. */
  addKeymap(entries: readonly KeymapEntry[]): () => void
  /** A command's first binding as this platform shows it, or `null` when it has none. */
  label(command: string): string | null
}

/** "Maximize (Alt+Shift+M)", or the bare text when the command has no binding. */
export function withShortcut(text: string, label: string | null): string {
  return label === null ? text : `${text} (${label})`
}

/**
 * The one keymap for the window manager and every owner above it. Each document gets its own
 * dispatcher with no key listeners of its own: its keyboard router offers it each key.
 */
export class Keymap {
  readonly platform: Platform
  #tables: readonly (readonly KeymapEntry[])[] = [WM_KEYMAP]
  readonly #dispatchers = new Set<BrowserDispatcher>()
  #entries: readonly KeymapEntry[] = WM_KEYMAP

  constructor(platform: Platform = detectPlatform()) {
    this.platform = platform
  }

  add(entries: readonly KeymapEntry[]): () => void {
    const table = entries.slice()
    this.#publish(this.#tables.concat([table]))
    return () => {
      if (!this.#tables.includes(table)) return
      this.#publish(this.#tables.filter((other) => other !== table))
    }
  }

  /** macOS shows symbols (⌥ ⇧ ↵); other platforms spell keys out (Alt+Shift+Enter). */
  label(command: string): string | null {
    const binding = this.#entries.find((entry) => 'command' in entry && entry.command === command)
    if (!binding) return null
    return formatForDisplay(binding.keys, {
      platform: this.platform,
      useSymbols: { keys: this.platform === 'mac' },
    })
  }

  /** A dispatcher for `doc` that follows this keymap until `signal` aborts. */
  dispatcher(doc: Document, signal: AbortSignal): BrowserDispatcher {
    const dispatcher = createBrowserDispatcher({
      root: doc,
      listenKeys: false,
      platform: this.platform,
      keymap: this.#entries,
    })
    this.#dispatchers.add(dispatcher)
    signal.addEventListener(
      'abort',
      () => {
        this.#dispatchers.delete(dispatcher)
        dispatcher.dispose()
      },
      { once: true },
    )
    return dispatcher
  }

  /** Compiling first means a rejected table leaves the keymap and every dispatcher unchanged. */
  #publish(tables: readonly (readonly KeymapEntry[])[]): void {
    const entries = tables.flat()
    compileKeymap(entries, this.platform)
    for (const dispatcher of this.#dispatchers) dispatcher.setKeymap(entries)
    this.#tables = tables
    this.#entries = entries
  }
}
