import type { TerminalGeneratedInput, TerminalKeyInput } from 'ghostty-webgpu'
import { stroke } from './keys'

/** What an input method is still working on arrives as a key with this code. */
const COMPOSING_KEY_CODE = 229
const COMPOSING_KEYS = /^(Dead|Process)$/
const ALT_GRAPH = 'AltGraph'
const PASTE_CODE = 'KeyV'
const INTERRUPT_CODE = 'KeyC'
const INTERRUPT_LETTER = 'c'
const LATIN_LETTER = /^[a-z]$/i
/** The keys that type no text and that a terminal takes. */
const NAMED_KEY =
  /^(Enter|Backspace|Escape|Insert|Delete|Home|End|PageUp|PageDown|Arrow(Up|Down|Left|Right)|F[1-9][0-9]?)$/
/** A modifier is held; which of its two keys makes no difference to what is sent. */
const SOME_SIDE = 'unknown'
/** What Ghostty sends on a Mac for the keys that edit by line (Command) and by word (Option). */
const MAC_LINE_EDITS: Readonly<Record<string, string>> = {
  ArrowLeft: '\x01',
  ArrowRight: '\x05',
  Backspace: '\x15',
}
const MAC_WORD_EDITS: Readonly<Record<string, string>> = {
  ArrowLeft: '\x1bb',
  ArrowRight: '\x1bf',
}
const APPLE = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? '')

/** A key, a paste or text, for a view to take as if it were typed there. */
export type TypedInput = TerminalGeneratedInput

export type KeyPress = Pick<
  KeyboardEvent,
  | 'key'
  | 'code'
  | 'keyCode'
  | 'ctrlKey'
  | 'altKey'
  | 'shiftKey'
  | 'metaKey'
  | 'isComposing'
  | 'getModifierState'
>

const isText = (key: string) => Array.from(key).length === 1

/** Safari ends a composition before the key that confirmed it, so `isComposing` is not enough. */
const isComposing = (event: KeyPress) =>
  event.isComposing || event.keyCode === COMPOSING_KEY_CODE || COMPOSING_KEYS.test(event.key)

/** The browser's paste shortcut, whose text then arrives as a paste. */
export function isPasteShortcut(event: KeyPress, apple = APPLE): boolean {
  if (event.code !== PASTE_CODE || event.altKey) return false
  if (apple) return event.metaKey && !event.ctrlKey && !event.shiftKey
  return event.ctrlKey && !event.metaKey
}

/** Ctrl or Alt with a character. Option types characters on Apple keyboards. */
const isChord = (event: KeyPress, apple: boolean) => event.ctrlKey || (event.altKey && !apple)

/** The text a terminal on a Mac sends for an editing key held with Command or Option alone. */
export function macEdit(event: KeyPress, apple = APPLE): string | undefined {
  if (!apple || isComposing(event) || event.ctrlKey || event.shiftKey) return undefined
  if (event.metaKey === event.altKey) return undefined
  return (event.metaKey ? MAC_LINE_EDITS : MAC_WORD_EDITS)[event.code]
}

/**
 * A key as a terminal takes it, for the terminal to encode. `undefined` leaves the key to the
 * browser: text, which arrives as input, Tab, the paste shortcut, keys an input method is using,
 * and shortcuts with Meta. `macEdit` has the few of those that a terminal takes.
 */
export function keyInput(event: KeyPress, apple = APPLE): TerminalKeyInput | undefined {
  if (!event.code || isComposing(event) || isPasteShortcut(event, apple)) return undefined
  if (event.metaKey || event.getModifierState(ALT_GRAPH)) return undefined
  const text = isText(event.key) ? event.key : ''
  const taken = text ? isChord(event, apple) : NAMED_KEY.test(event.key)
  if (!taken) return undefined
  return {
    ...stroke(event.code),
    text,
    modifiers: {
      control: event.ctrlKey ? SOME_SIDE : undefined,
      alt: event.altKey ? SOME_SIDE : undefined,
      shift: event.shiftKey ? SOME_SIDE : undefined,
    },
  }
}

/** Ctrl+C: the letter typed, or the key in C's place on a layout without Latin letters. */
export function isInterruptKey({ code, text, modifiers }: TerminalKeyInput): boolean {
  if (!modifiers?.control || modifiers.alt || modifiers.shift) return false
  if (LATIN_LETTER.test(text)) return text.toLowerCase() === INTERRUPT_LETTER
  return code === INTERRUPT_CODE
}
