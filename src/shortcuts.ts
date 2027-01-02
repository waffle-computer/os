import {
  compileKeymap,
  createBrowserDispatcher,
  detectPlatform,
  formatForDisplay,
  parseShortcut,
  type BrowserDispatcher,
  type ChordOutcome,
  type FocusNodeOptions,
  type HostedFocusNode,
  type KeymapEntry,
  type Platform,
} from '@shaulavo/hotkeys'
import { typesWithOption } from './option-key'

export interface KeyScopeOptions extends Omit<FocusNodeOptions<KeyboardEvent>, 'parent'> {
  readonly bindings: readonly KeymapEntry[]
}

export interface KeyScope {
  /** Also match at these elements until removal, for example on a recovery page. */
  attach(element: HTMLElement): () => void
  dispose(): void
}

export interface HostedKeys {
  /** Bind commands under the host's focus node for at most this presentation. */
  scope(element: HTMLElement, options: KeyScopeOptions, signal?: AbortSignal): KeyScope
  /** Adds bindings after the host's; returns their removal. */
  addKeymap(entries: readonly KeymapEntry[]): () => void
  /** A command's first binding as this platform shows it, or `null` when it has none. */
  label(command: string): string | null
  /** The same binding as individual keys, grouped by stroke, plus its full platform label. */
  keycaps(command: string): { label: string; strokes: string[][] } | null
}

// A caller may use the same entry for several nodes or for a global remap.
const bindingOwners = new WeakMap<KeymapEntry, HostedFocusNode>()

function scopedBindings(entries: readonly KeymapEntry[], node: HostedFocusNode) {
  return entries.map((entry) => {
    const local = { ...entry }
    bindingOwners.set(local, node)
    return local
  })
}

/** Release element ties, the focus node and its table together, including on partial setup. */
export class ShortcutScopes implements HostedKeys {
  readonly #doc: Document
  readonly #dispatcher: BrowserDispatcher
  readonly #root: HostedFocusNode
  readonly #keymap: ShortcutMap
  readonly #signal: AbortSignal
  readonly #ties = new Map<HTMLElement, () => void>()

  constructor(
    doc: Document,
    dispatcher: BrowserDispatcher,
    root: HostedFocusNode,
    keymap: ShortcutMap,
    signal: AbortSignal,
  ) {
    this.#doc = doc
    this.#dispatcher = dispatcher
    this.#root = root
    this.#keymap = keymap
    this.#signal = signal
  }

  contains(target: Node): boolean {
    for (const element of this.#ties.keys()) {
      if (element === this.#doc.body || element === this.#doc.documentElement) continue
      if (element.contains(target)) return true
    }
    return false
  }

  scope(element: HTMLElement, options: KeyScopeOptions, signal?: AbortSignal): KeyScope {
    this.#signal.throwIfAborted()
    signal?.throwIfAborted()
    const { bindings, ...config } = options
    const node = this.#dispatcher.createNode({ ...config, parent: this.#root })
    const lifetime = new AbortController()
    const dispose = () => lifetime.abort()
    lifetime.signal.addEventListener('abort', () => node.remove(), { once: true })
    const attach = (el: HTMLElement) => this.#attach(node, el, lifetime.signal)
    try {
      attach(element)
      const remove = this.#keymap.add(scopedBindings(bindings, node))
      lifetime.signal.addEventListener('abort', remove, { once: true })
      this.#signal.addEventListener('abort', dispose, { once: true, signal: lifetime.signal })
      signal?.addEventListener('abort', dispose, { once: true, signal: lifetime.signal })
      return { attach, dispose }
    } catch (error) {
      dispose()
      throw error
    }
  }

  #attach(node: HostedFocusNode, element: HTMLElement, signal: AbortSignal): () => void {
    signal.throwIfAborted()
    if (element.ownerDocument !== this.#doc) throw new Error('Shortcut in another document')
    if (this.#ties.has(element)) throw new Error('Shortcut scope already attached')
    const detach = this.#dispatcher.attachElement(node, element)
    const release = () => {
      if (this.#ties.get(element) !== release) return
      this.#ties.delete(element)
      signal.removeEventListener('abort', release)
      detach()
    }
    this.#ties.set(element, release)
    signal.addEventListener('abort', release, { once: true })
    return release
  }

  addKeymap(entries: readonly KeymapEntry[]): () => void {
    this.#signal.throwIfAborted()
    const remove = this.#keymap.add(entries)
    this.#signal.addEventListener('abort', remove, { once: true })
    return () => {
      this.#signal.removeEventListener('abort', remove)
      remove()
    }
  }

  label(command: string): string | null {
    return this.#keymap.label(command)
  }

  keycaps(command: string) {
    return this.#keymap.keycaps(command)
  }
}

/** "Maximize (Alt+Shift+M)", or the bare text when the command has no binding. */
export function withShortcut(text: string, label: string | null): string {
  return label === null ? text : `${text} (${label})`
}

const symbolKeys = { Minus: '−', '-': '−' }
const pcKeys = { ...symbolKeys, Space: 'Space' }

const attached = new WeakSet<Document>()

/** One binding table for all of a host's documents. Each host routes keys to its dispatcher. */
export class ShortcutMap {
  readonly platform: Platform
  #tables: readonly (readonly KeymapEntry[])[]
  readonly #dispatchers = new Set<BrowserDispatcher>()
  #entries: readonly KeymapEntry[]

  constructor(entries: readonly KeymapEntry[], platform: Platform = detectPlatform()) {
    this.platform = platform
    this.#entries = entries
    this.#tables = [entries]
  }

  add(entries: readonly KeymapEntry[]): () => void {
    if (!entries.length) return () => {}
    const table = entries.slice()
    this.#publish(this.#tables.concat([table]))
    return () => {
      if (!this.#tables.includes(table)) return
      this.#publish(this.#tables.filter((other) => other !== table))
    }
  }

  #binding(command: string) {
    return this.#entries.find((entry) => 'command' in entry && entry.command === command)
  }

  #label(binding: KeymapEntry) {
    return formatForDisplay(binding.keys, {
      platform: this.platform,
      useSymbols: { keys: this.platform === 'mac' },
    })
  }

  /** macOS shows symbols (⌥ ⇧ ↵); other platforms spell keys out (Alt+Shift+Enter). */
  label(command: string): string | null {
    const binding = this.#binding(command)
    return binding ? this.#label(binding) : null
  }

  keycaps(command: string) {
    const binding = this.#binding(command)
    if (!binding) return null
    // Formatting a whole sequence with parts: true would flatten the stroke boundaries.
    const shortcut = parseShortcut(binding.keys)
    if (!shortcut.ok) return null
    const platform = this.platform
    const keyLabels = platform === 'mac' ? symbolKeys : pcKeys
    const strokes = shortcut.value.map((stroke) =>
      formatForDisplay(stroke, { platform, parts: true, keyLabels }),
    )
    return { label: this.#label(binding), strokes }
  }

  /** A dispatcher for `doc` that follows this keymap until `signal` aborts. */
  dispatcher(doc: Document, signal: AbortSignal): BrowserDispatcher {
    signal.throwIfAborted()
    if (attached.has(doc)) throw new Error('Shortcut dispatcher already attached')
    const dispatcher: BrowserDispatcher = createBrowserDispatcher({
      root: doc,
      listenKeys: false,
      platform: this.platform,
      keymap: this.#entries,
      isAvailable: ({ entry }, event) => {
        if (this.platform === 'mac' && typesWithOption(event, false)) return false
        const owner = bindingOwners.get(entry)
        return !owner || dispatcher.focused() === owner
      },
    })
    attached.add(doc)
    this.#dispatchers.add(dispatcher)
    signal.addEventListener(
      'abort',
      () => {
        attached.delete(doc)
        this.#dispatchers.delete(dispatcher)
        dispatcher.dispose()
      },
      { once: true },
    )
    return dispatcher
  }

  #applyKeymap(entries: readonly KeymapEntry[]): void {
    if (!this.#dispatchers.size) {
      compileKeymap(entries, this.platform)
      return
    }
    for (const dispatcher of this.#dispatchers) dispatcher.setKeymap(entries)
  }

  /** Every live dispatcher compiles before mutating; validate directly when none are attached. */
  #publish(tables: readonly (readonly KeymapEntry[])[]): void {
    const entries = tables.flat()
    this.#applyKeymap(entries)
    this.#tables = tables
    this.#entries = entries
  }
}

interface HostedKeysOptions {
  readonly roots: readonly HTMLElement[]
  readonly pageKeys?: boolean
  /** Keys for the host's roots and unclaimed page, shadowed by any focused child scope. */
  readonly rootScope?: Pick<KeyScopeOptions, 'bindings' | 'commands'>
  /** Return false to leave Escape to the focused control. */
  readonly dismiss?: () => boolean
}

const KeyEvent = { Down: 'keydown', Up: 'keyup' } as const
const END_CHORD: ChordOutcome = 'superseded'
const DISMISS = 'host.dismiss'
const ESCAPE = 'Escape'
const IME_PROCESS_KEY = 'Process'
const IME_KEY_CODE = 229

/** A host with no keyboard router of its own. Scoped bindings share one capture listener. */
export function createHostedKeys(
  doc: Document,
  signal: AbortSignal,
  { roots, pageKeys, rootScope, dismiss }: HostedKeysOptions,
): HostedKeys {
  if (roots.some((root) => root.ownerDocument !== doc))
    throw new Error('Input root in another document')
  const map = new ShortcutMap(dismiss ? [{ keys: ESCAPE, command: DISMISS }] : [])
  const dispatcher = map.dispatcher(doc, signal)
  const root = dispatcher.createNode({
    commands: {
      ...rootScope?.commands,
      [DISMISS]: ({ input }) => !input?.repeat && (dismiss?.() ?? false),
    },
  })
  dispatcher.attachElement(root, doc.documentElement)
  const keys = new ShortcutScopes(doc, dispatcher, root, map, signal)
  if (rootScope) keys.addKeymap(scopedBindings(rootScope.bindings, root))

  function owns(target: EventTarget | null): boolean {
    if (target === doc.body || target === doc.documentElement) return Boolean(pageKeys)
    if (!target || !('nodeType' in target)) return false
    const node = target as Node
    return roots.some((element) => element.contains(node)) || keys.contains(node)
  }

  function down(event: KeyboardEvent): void {
    if (event.isComposing || event.keyCode === IME_KEY_CODE || event.key === IME_PROCESS_KEY) return
    if (event.defaultPrevented || !doc.hasFocus()) return
    if (!owns(event.target) || (event.key === ESCAPE && doc.pointerLockElement)) {
      dispatcher.cancel(END_CHORD)
      return
    }
    dispatcher.claimKeybinding(event)
  }

  doc.addEventListener(KeyEvent.Down, down, { capture: true, signal })
  doc.addEventListener(KeyEvent.Up, dispatcher.claimKeybinding, { capture: true, signal })
  return keys
}
