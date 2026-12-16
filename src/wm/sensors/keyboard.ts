import { LayoutMode, WindowKind, WindowStateKey, type LayoutModeValue } from '../contract'
import { WmCommandKind, type WmCommand } from '../engine/commands'
import type { LayerEntry } from '../engine/layers'
import { ShellMode, type ShellModeValue } from '../engine/model'
import {
  KeyForwardResult,
  matchWmChord,
  WmChordAction,
  type KeyForwardResultValue,
  type WmChordActionValue,
} from '../input'
import type { SensorEngine } from './pointer'

export const LAYOUT_CYCLE: readonly LayoutModeValue[] = [
  LayoutMode.Floating,
  LayoutMode.Scrolling,
  LayoutMode.Tiling,
]

/** Chords Console mode keeps: it has no layouts and no terminal windows to open. */
const CONSOLE_CHORDS: ReadonlySet<WmChordActionValue> = new Set([
  WmChordAction.FocusPrev,
  WmChordAction.FocusNext,
  WmChordAction.CloseFocused,
])

const KeyboardDomEvent = {
  KeyDown: 'keydown',
  KeyUp: 'keyup',
  Blur: 'blur',
} as const

const ESCAPE_KEY = 'Escape'
const IME_PROCESS_KEY = 'Process'
const IME_KEY_CODE = 229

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

export interface KeyboardRouterOptions {
  readonly engine: RouterEngine
  readonly output: string
  readonly pointer: { readonly active: boolean; cancel(): boolean }
  readonly client: () => KeyboardClient | null
  readonly onNewTerminal: () => void
  /** Shows or hides the `/dev/console` panel (Desktop mode). */
  readonly onToggleConsole: () => void
}

function isComposing(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === IME_KEY_CODE || event.key === IME_PROCESS_KEY
}

function consume(event: Event): void {
  event.preventDefault()
  event.stopPropagation()
}

/**
 * The one capture-phase key owner on a document. Fixed priority: IME composition passes,
 * Escape cancels a drag, then dismisses the topmost layer, then WM chords, then the focused
 * Wayland client; everything else reaches its target (Ghostty) untouched. While the page holds
 * a Pointer Lock, Escape is the browser's unlock gesture: it cancels and dismisses nothing and
 * goes on to the focused client.
 */
export class KeyboardRouter implements EventListenerObject {
  readonly #doc: Document
  readonly #options: KeyboardRouterOptions
  readonly #consumedCodes = new Set<string>()

  constructor(doc: Document, options: KeyboardRouterOptions, signal: AbortSignal) {
    this.#doc = doc
    this.#options = options
    doc.addEventListener(KeyboardDomEvent.KeyDown, this, { capture: true, signal })
    doc.addEventListener(KeyboardDomEvent.KeyUp, this, { capture: true, signal })
    doc.defaultView?.addEventListener(KeyboardDomEvent.Blur, this, { signal })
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
    this.#options.pointer.cancel()
  }

  #onKeyDown(event: KeyboardEvent): void {
    if (isComposing(event)) return
    if (this.#routeEscape(event)) return
    const chord = this.#chordFor(event)
    if (chord !== null) {
      this.#consume(event)
      this.#runChord(chord)
      return
    }
    const client = this.#focusedClient()
    if (!client) return
    const result = client.keyDown(event)
    if (result === KeyForwardResult.Ignored) return
    if (result === KeyForwardResult.Consumed) event.preventDefault()
    event.stopPropagation()
  }

  #routeEscape(event: KeyboardEvent): boolean {
    // Engines without Pointer Lock (iOS WebKit) leave `pointerLockElement` undefined.
    if (event.key !== ESCAPE_KEY || this.#doc.pointerLockElement) return false
    const { engine, pointer } = this.#options
    if (pointer.active && pointer.cancel()) {
      this.#consume(event)
      return true
    }
    if (!engine.layers.some((layer) => layer.dismissOnEscape)) return false
    this.#consume(event)
    engine.run([{ kind: WmCommandKind.LayerEscape }])
    return true
  }

  #onKeyUp(event: KeyboardEvent): void {
    if (this.#consumedCodes.delete(event.code)) {
      consume(event)
      return
    }
    if (this.#focusedClient()?.keyUp(event)) consume(event)
  }

  #consume(event: KeyboardEvent): void {
    consume(event)
    this.#consumedCodes.add(event.code)
  }

  #chordFor(event: KeyboardEvent): WmChordActionValue | null {
    const chord = matchWmChord(event)
    if (chord === null) return null
    if (this.#options.engine.shell === ShellMode.Console && !CONSOLE_CHORDS.has(chord)) return null
    return chord
  }

  #focusedClient(): KeyboardClient | null {
    const { engine } = this.#options
    const focused = engine.focusedId === null ? undefined : engine.get(engine.focusedId)
    if (focused?.kind !== WindowKind.Wayland) return null
    return this.#options.client()
  }

  #runChord(action: WmChordActionValue): void {
    if (action === WmChordAction.NewTerminal) {
      this.#options.onNewTerminal()
      return
    }
    if (action === WmChordAction.ToggleConsole) {
      this.#options.onToggleConsole()
      return
    }
    const command = this.#chordCommand(action)
    if (command) this.#options.engine.run([command])
  }

  #chordCommand(action: WmChordActionValue): WmCommand | null {
    const { engine, output } = this.#options
    const focused = engine.focusedId
    switch (action) {
      case WmChordAction.NewTerminal:
      case WmChordAction.ToggleConsole:
        return null
      case WmChordAction.CloseFocused:
        return focused === null ? null : { kind: WmCommandKind.Close, id: focused }
      case WmChordAction.FocusPrev:
        return { kind: WmCommandKind.FocusAdjacent, delta: -1 }
      case WmChordAction.FocusNext:
        return { kind: WmCommandKind.FocusAdjacent, delta: 1 }
      case WmChordAction.CycleLayout: {
        const current = engine.layoutOf(output) ?? LayoutMode.Floating
        const next = LAYOUT_CYCLE[(LAYOUT_CYCLE.indexOf(current) + 1) % LAYOUT_CYCLE.length]!
        return { kind: WmCommandKind.SetLayout, output, layout: next }
      }
      case WmChordAction.ToggleMaximize:
        if (focused === null) return null
        return { kind: WmCommandKind.ToggleState, id: focused, state: WindowStateKey.Maximized }
      case WmChordAction.ToggleFullscreen:
        if (focused === null) return null
        return { kind: WmCommandKind.ToggleState, id: focused, state: WindowStateKey.Fullscreen }
    }
  }
}
