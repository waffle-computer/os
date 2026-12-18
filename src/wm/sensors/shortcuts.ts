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
import { WM_CATALOGUE, WmKeyContext, type WmKeyContextValue } from './catalogue'

export const SHELL_KEY_CONTEXT: Readonly<Record<ShellModeValue, WmKeyContextValue>> = {
  [ShellMode.Desktop]: WmKeyContext.Desktop,
  [ShellMode.Console]: WmKeyContext.Console,
}

const WM_KEYMAP: readonly KeymapEntry[] = WM_CATALOGUE.flatMap(({ id, keys, context }) => {
  if (keys === null) return []
  return [context === null ? { keys, command: id } : { keys, command: id, context }]
})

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

/** Every printable ASCII character but Space, which all layouts type without Option. */
const ASCII_CHARACTER = /^[!-~]$/
/** The `key` of a press that only starts a character, which the next one completes. */
const DEAD_KEY = 'Dead'

/**
 * Whether Option makes this press type an ASCII character on a Mac, or start a character. Some
 * layouts have no other way to type `]`, `{`, `|` or `^`, so the press is the page's even where a
 * binding has that key.
 */
function typesWithOption({ altKey, ctrlKey, metaKey, key }: KeyboardEvent): boolean {
  if (!altKey || ctrlKey || metaKey) return false
  return key === DEAD_KEY || ASCII_CHARACTER.test(key)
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
      isAvailable: (_binding, event) => this.platform !== 'mac' || !typesWithOption(event),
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
