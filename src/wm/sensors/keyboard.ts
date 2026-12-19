import type { BrowserDispatcher, ChordOutcome, CommandHandler } from '@shaulavo/hotkeys'
import {
  LayoutMode,
  WindowKind,
  WindowStateKey,
  type LayoutModeValue,
  type WindowStateKeyValue,
} from '../contract'
import { WmCommandKind, type WmCommand } from '../engine/commands'
import type { LayerEntry } from '../engine/layers'
import type { ShellModeValue } from '../engine/model'
import { KeyForwardResult, type KeyForwardResultValue } from '../input'
import type { SensorEngine } from './pointer'
import {
  ARRANGE_ENTRIES,
  WmShortcut,
  type ArrangeActionValue,
  type ArrangeEntry,
  type WmShortcutValue,
} from './catalogue'
import { SHELL_KEY_CONTEXT, type HostedKeys, type Keymap } from './shortcuts'

export const LAYOUT_CYCLE: readonly LayoutModeValue[] = [
  LayoutMode.Floating,
  LayoutMode.Scrolling,
  LayoutMode.Tiling,
]

const KeyboardDomEvent = {
  KeyDown: 'keydown',
  KeyUp: 'keyup',
  Blur: 'blur',
} as const

const ESCAPE_KEY = 'Escape'
const IME_PROCESS_KEY = 'Process'
const IME_KEY_CODE = 229
/** An Escape the router handles also ends a half-typed chord, as the user meant to back out. */
const ESCAPE_ENDS_CHORD: ChordOutcome = 'superseded'

export interface RouterEngine extends SensorEngine {
  readonly shell: ShellModeValue
  readonly layers: readonly LayerEntry[]
  layoutOf(output: string): LayoutModeValue | undefined
}

/** The focused Wayland client's keyboard (the compositor host). */
export interface KeyboardClient {
  keyDown(event: KeyboardEvent): KeyForwardResultValue
  keyUp(event: KeyboardEvent): boolean
  /** The window lost focus: drop held keys and pending transfers. */
  blur(): void
}

/** A pointer drag that Escape and a lost window focus abandon. */
export interface CancellableDrag {
  /** A drag (not just a press) is in progress. */
  readonly active: boolean
  /** Abandons the press or drag; returns whether a drag was in progress. */
  cancel(): boolean
}

export interface KeyboardRouterOptions {
  readonly engine: RouterEngine
  readonly output: string
  /** Window-chrome drags and the phone's gestures on this document. */
  readonly drags: readonly CancellableDrag[]
  readonly client: () => KeyboardClient | null
  /** The shared keymap; the router owns this document's dispatcher for it. */
  readonly keymap: Keymap
  readonly onNewTerminal: () => void
  /** Shows or hides the `/dev/console` panel (Desktop mode). */
  readonly onToggleConsole: () => void
  /** Opens or closes the phone overview; `false` leaves the key to the page. */
  readonly onToggleOverview: () => boolean
  /** The window that shortcuts move and size. */
  readonly arrangeTarget: () => string | null
}

type WmHandlers = Readonly<
  Record<WmShortcutValue, CommandHandler<KeyboardEvent>> &
    Partial<Record<ArrangeActionValue, CommandHandler<KeyboardEvent>>>
>

function isComposing(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === IME_KEY_CODE || event.key === IME_PROCESS_KEY
}

function consume(event: Event): void {
  event.preventDefault()
  event.stopPropagation()
}

/**
 * A chord acts once per press. The dispatcher swallows the auto-repeat of a press it claimed; a
 * repeat it never saw pressed passes on to whoever has focus.
 */
function once(run: () => void): CommandHandler<KeyboardEvent> {
  return (event) => {
    if (event.input?.repeat) return false
    run()
    return true
  }
}

/**
 * The one capture-phase key owner on a document. Fixed priority: IME composition passes,
 * Escape cancels a drag, then dismisses the topmost layer, then the keymap (window manager
 * chords and every scope attached to the document's focus tree), then the focused Wayland
 * client; everything else reaches its target (Ghostty) untouched. While the page holds a
 * Pointer Lock, Escape is the browser's unlock gesture: it cancels and dismisses nothing and goes
 * on to the focused client.
 */
export class KeyboardRouter implements EventListenerObject {
  /** What layers above the window manager bind keys through on this document. */
  readonly keys: HostedKeys
  readonly #doc: Document
  readonly #options: KeyboardRouterOptions
  readonly #dispatcher: BrowserDispatcher
  readonly #consumedCodes = new Set<string>()

  constructor(doc: Document, options: KeyboardRouterOptions, signal: AbortSignal) {
    this.#doc = doc
    this.#options = options
    const { engine, keymap } = options
    const dispatcher = keymap.dispatcher(doc, signal)
    const root = dispatcher.createNode({
      readContext: () => SHELL_KEY_CONTEXT[engine.shell],
      commands: this.#handlers(),
    })
    dispatcher.attachElement(root, doc.documentElement)
    this.#dispatcher = dispatcher
    this.keys = {
      dispatcher: dispatcher.asHosted(),
      root,
      addKeymap: (entries) => {
        signal.throwIfAborted()
        const remove = keymap.add(entries)
        signal.addEventListener('abort', remove, { once: true })
        return () => {
          signal.removeEventListener('abort', remove)
          remove()
        }
      },
      label: (command) => keymap.label(command),
    }
    doc.addEventListener(KeyboardDomEvent.KeyDown, this, { capture: true, signal })
    doc.addEventListener(KeyboardDomEvent.KeyUp, this, { capture: true, signal })
    doc.defaultView?.addEventListener(KeyboardDomEvent.Blur, this, { signal })
    signal.addEventListener('abort', () => options.client()?.blur(), { once: true })
  }

  handleEvent(event: Event): void {
    if (event.type === KeyboardDomEvent.KeyDown) {
      this.#onKeyDown(event as KeyboardEvent)
      return
    }
    if (event.type === KeyboardDomEvent.KeyUp) {
      this.#onKeyUp(event as KeyboardEvent)
      return
    }
    if (event.type !== KeyboardDomEvent.Blur) return
    this.#consumedCodes.clear()
    this.#options.client()?.blur()
    for (const drag of this.#options.drags) drag.cancel()
  }

  #onKeyDown(event: KeyboardEvent): void {
    if (isComposing(event)) return
    if (this.#isUnlockEscape(event)) {
      this.#dispatcher.cancel(ESCAPE_ENDS_CHORD)
      this.#toClient(event)
      return
    }
    if (this.#routeEscape(event)) {
      this.#dispatcher.cancel(ESCAPE_ENDS_CHORD)
      return
    }
    // A claimed binding has already been prevented and stopped by the dispatcher.
    if (this.#dispatcher.claimKeybinding(event)) return
    this.#toClient(event)
  }

  /** Escape under a page Pointer Lock unlocks it; only the locked client also sees it. */
  #isUnlockEscape(event: KeyboardEvent): boolean {
    // Engines without Pointer Lock (iOS WebKit) leave `pointerLockElement` undefined.
    return event.key === ESCAPE_KEY && Boolean(this.#doc.pointerLockElement)
  }

  #toClient(event: KeyboardEvent): void {
    const client = this.#focusedClient()
    if (!client) return
    const result = client.keyDown(event)
    if (result === KeyForwardResult.Ignored) return
    if (result === KeyForwardResult.Consumed) event.preventDefault()
    event.stopPropagation()
  }

  #routeEscape(event: KeyboardEvent): boolean {
    if (event.key !== ESCAPE_KEY) return false
    if (this.#cancelDrags()) {
      this.#consume(event)
      return true
    }
    const { engine } = this.#options
    if (!engine.layers.some((layer) => layer.dismissOnEscape)) return false
    this.#consume(event)
    engine.run([{ kind: WmCommandKind.LayerEscape }])
    return true
  }

  /** Escape abandons every drag in progress; returns whether there was one. */
  #cancelDrags(): boolean {
    let cancelled = false
    for (const drag of this.#options.drags) {
      if (drag.active && drag.cancel()) cancelled = true
    }
    return cancelled
  }

  #onKeyUp(event: KeyboardEvent): void {
    if (this.#consumedCodes.delete(event.code)) {
      consume(event)
      return
    }
    // The release of a key a binding took is the dispatcher's, and it swallows it.
    if (this.#dispatcher.claimKeybinding(event)) return
    if (this.#focusedClient()?.keyUp(event)) consume(event)
  }

  /** Escape the router itself handled: its release is swallowed too. */
  #consume(event: KeyboardEvent): void {
    consume(event)
    this.#consumedCodes.add(event.code)
  }

  #focusedClient(): KeyboardClient | null {
    const { engine } = this.#options
    const focused = engine.focusedId === null ? undefined : engine.get(engine.focusedId)
    if (focused?.kind !== WindowKind.Wayland) return null
    return this.#options.client()
  }

  #handlers(): WmHandlers {
    const { onNewTerminal, onToggleConsole, onToggleOverview } = this.#options
    const run = (command: () => WmCommand | null) => once(() => this.#run(command()))
    const arrange = ARRANGE_ENTRIES.map((entry) => [entry.id, run(() => this.#arrange(entry))])
    return {
      ...Object.fromEntries(arrange),
      [WmShortcut.NewTerminal]: once(() => onNewTerminal()),
      [WmShortcut.ToggleConsole]: once(() => onToggleConsole()),
      [WmShortcut.ToggleOverview]: (event) => !event.input?.repeat && onToggleOverview(),
      [WmShortcut.CloseFocused]: run(() => this.#closeFocused()),
      [WmShortcut.FocusPrev]: run(() => ({ kind: WmCommandKind.FocusAdjacent, delta: -1 })),
      [WmShortcut.FocusNext]: run(() => ({ kind: WmCommandKind.FocusAdjacent, delta: 1 })),
      [WmShortcut.CycleLayout]: run(() => this.#nextLayout()),
      [WmShortcut.ToggleMaximize]: run(() => this.#toggle(WindowStateKey.Maximized)),
      [WmShortcut.ToggleFullscreen]: run(() => this.#toggle(WindowStateKey.Fullscreen)),
    }
  }

  #run(command: WmCommand | null): void {
    if (command) this.#options.engine.run([command])
  }

  #arrange(entry: ArrangeEntry): WmCommand | null {
    const target = this.#options.arrangeTarget()
    return target === null ? null : entry.command(target)
  }

  #closeFocused(): WmCommand | null {
    const focused = this.#options.engine.focusedId
    return focused === null ? null : { kind: WmCommandKind.Close, id: focused }
  }

  #toggle(state: WindowStateKeyValue): WmCommand | null {
    const focused = this.#options.engine.focusedId
    if (focused === null) return null
    return { kind: WmCommandKind.ToggleState, id: focused, state }
  }

  #nextLayout(): WmCommand {
    const { engine, output } = this.#options
    const current = engine.layoutOf(output) ?? LayoutMode.Floating
    const next = LAYOUT_CYCLE[(LAYOUT_CYCLE.indexOf(current) + 1) % LAYOUT_CYCLE.length]!
    return { kind: WmCommandKind.SetLayout, output, layout: next }
  }
}
