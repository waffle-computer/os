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
import { MAIN_OUTPUT, ShellMode, type ShellModeValue } from '../engine/model'
import { KeyForwardResult, type KeyForwardResultValue } from '../input'
import type { LayerElements } from './layers'
import type { SensorEngine } from './pointer'
import {
  ARRANGE_ENTRIES,
  WmShortcut,
  type ArrangeActionValue,
  type ArrangeEntry,
  type WmShortcutValue,
} from './catalogue'
import { SHELL_KEY_CONTEXT, ShortcutScopes, type Keymap } from './shortcuts'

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
/** Escape and typing outside the presentation end any pending chord. */
const END_CHORD: ChordOutcome = 'superseded'

export interface RouterEngine extends SensorEngine {
  readonly shell: ShellModeValue
  readonly layers: readonly LayerEntry[]
  layoutOf(output: string): LayoutModeValue | undefined
}

/** The focused Wayland client's keyboard (the compositor host). */
export interface KeyboardClient {
  /** The selected client's registered surface or composition field has DOM focus. */
  acceptsInput(target: EventTarget | null): boolean
  /** Whether `target` is the sole matching IME field for Wayland window `windowId`. */
  ownsImeField?(windowId: string, target: EventTarget | null): boolean
  keyDown(event: KeyboardEvent): KeyForwardResultValue
  /** Match held keys even over another control. Return false for an unowned release. */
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
  readonly local: (id: string) => boolean
  /** The front, visible, registered local client owning `field`, when outputs share focus. */
  readonly frontClient: (field: Element) => string | null
  readonly roots: readonly HTMLElement[]
  readonly pageKeys: boolean
  readonly layers: LayerElements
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
  readonly keys: ShortcutScopes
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
    this.keys = new ShortcutScopes(doc, dispatcher, root, keymap, signal)
    doc.addEventListener(KeyboardDomEvent.KeyDown, this, { capture: true, signal })
    doc.addEventListener(KeyboardDomEvent.KeyUp, this, { capture: true, signal })
    doc.defaultView?.addEventListener(KeyboardDomEvent.Blur, this, { signal })
    signal.addEventListener('abort', () => this.#focusedClient()?.blur(), { once: true })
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
    this.#focusedClient()?.blur()
    for (const drag of this.#options.drags) drag.cancel()
  }

  #onKeyDown(event: KeyboardEvent): void {
    if (isComposing(event) || !this.#doc.hasFocus()) return
    if (this.#isUnlockEscape(event)) {
      this.#dispatcher.cancel(END_CHORD)
      if (this.#owns(this.#doc.pointerLockElement)) this.#toClient(event, this.#focusedClient())
      return
    }
    if (!this.#restoreLocalFocus(event)) return
    const client = this.#focusedClient()
    const guest = client?.acceptsInput(event.target) ?? false
    const owned = guest || this.#owns(event.target)
    if (this.#routeEscape(event, owned) || !owned) {
      this.#dispatcher.cancel(END_CHORD)
      return
    }
    // A claimed binding has already been prevented and stopped by the dispatcher.
    if (this.#dispatcher.claimKeybinding(event)) return
    if (guest) this.#toClient(event, client)
  }

  /** Returning to a document can leave its host or IME field active without another focusin.
   * Select it before matching shortcuts or passing this very key to the client. */
  #restoreLocalFocus(event: KeyboardEvent): boolean {
    if (!event.isTrusted || event.repeat || this.#doc.pointerLockElement) return true
    const field = this.#doc.activeElement
    if (!field || field !== event.target) return true
    const { engine, frontClient, layers } = this.#options
    if (engine.shell !== ShellMode.Desktop || engine.layers.some((layer) => layer.holdsFocus))
      return true
    if (engine.layers.some(({ id }) => layers.contains(id, field))) return true
    const id = frontClient(field)
    if (id === null || id === engine.focusedId) return true
    engine.run([{ kind: WmCommandKind.Focus, id }])
    // Focus effects can synchronously replace this presentation or the field.
    return (
      engine.focusedId === id &&
      this.#doc.hasFocus() &&
      this.#doc.activeElement === field &&
      frontClient(field) === id
    )
  }

  /** Escape under a page Pointer Lock unlocks it; only the locked client also sees it. */
  #isUnlockEscape(event: KeyboardEvent): boolean {
    // Engines without Pointer Lock (iOS WebKit) leave `pointerLockElement` undefined.
    return event.key === ESCAPE_KEY && Boolean(this.#doc.pointerLockElement)
  }

  #owns(target: EventTarget | null): boolean {
    if (target === this.#doc.body || target === this.#doc.documentElement)
      return this.#options.pageKeys
    if (!target || !('nodeType' in target)) return false
    const node = target as Node
    const { roots, engine, layers } = this.#options
    if (roots.some((root) => root.contains(node)) || this.keys.contains(node)) return true
    return engine.layers.some(({ id }) => layers.contains(id, node))
  }

  #toClient(event: KeyboardEvent, client: KeyboardClient | null): void {
    if (!client) return
    const result = client.keyDown(event)
    if (result === KeyForwardResult.Ignored) return
    if (result === KeyForwardResult.Consumed) event.preventDefault()
    event.stopPropagation()
  }

  #routeEscape(event: KeyboardEvent, owned: boolean): boolean {
    if (event.key !== ESCAPE_KEY) return false
    if (this.#cancelDrags()) {
      this.#consume(event)
      return true
    }
    if (!owned || this.#options.output !== MAIN_OUTPUT) return false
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
    if (!this.#doc.hasFocus()) return
    if (this.#consumedCodes.delete(event.code)) {
      consume(event)
      return
    }
    // The release of a key a binding took is the dispatcher's, and it swallows it.
    if (this.#dispatcher.claimKeybinding(event)) return
    // A held key can end over a host field. The client's tracker accepts only keys it owns.
    if (this.#focusedClient()?.keyUp(event)) consume(event)
  }

  /** Escape the router itself handled: its release is swallowed too. */
  #consume(event: KeyboardEvent): void {
    consume(event)
    this.#consumedCodes.add(event.code)
  }

  #localFocus(): string | null {
    const { engine, local } = this.#options
    const id = engine.focusedId
    return id !== null && local(id) ? id : null
  }

  #focusedClient(): KeyboardClient | null {
    const { engine } = this.#options
    const id = this.#localFocus()
    const focused = id === null ? undefined : engine.get(id)
    if (focused?.kind !== WindowKind.Wayland) return null
    return this.#options.client()
  }

  #handlers(): WmHandlers {
    const { onNewTerminal, onToggleConsole, onToggleOverview, output } = this.#options
    const main = output === MAIN_OUTPUT
    const run = (command: () => WmCommand | null) => once(() => this.#run(command()))
    const arrange = ARRANGE_ENTRIES.map((entry) => [entry.id, run(() => this.#arrange(entry))])
    return {
      ...Object.fromEntries(arrange),
      [WmShortcut.NewTerminal]: once(() => onNewTerminal()),
      [WmShortcut.ToggleConsole]: main ? once(onToggleConsole) : () => false,
      [WmShortcut.ToggleOverview]: (event) => main && !event.input?.repeat && onToggleOverview(),
      [WmShortcut.CloseFocused]: run(() => this.#closeFocused()),
      [WmShortcut.FocusPrev]: run(() => this.#adjacent(-1)),
      [WmShortcut.FocusNext]: run(() => this.#adjacent(1)),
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
    return target !== null && this.#options.local(target) ? entry.command(target) : null
  }

  #adjacent(delta: -1 | 1): WmCommand | null {
    const { engine, output } = this.#options
    if (engine.shell === ShellMode.Console && output !== MAIN_OUTPUT) return null
    if (engine.shell !== ShellMode.Console && this.#localFocus() === null) return null
    return { kind: WmCommandKind.FocusAdjacent, delta }
  }

  #closeFocused(): WmCommand | null {
    const focused = this.#localFocus()
    return focused === null ? null : { kind: WmCommandKind.Close, id: focused }
  }

  #toggle(state: WindowStateKeyValue): WmCommand | null {
    const focused = this.#localFocus()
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
