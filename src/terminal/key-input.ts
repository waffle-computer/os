import { APPLE } from './platform'
import { terminalKeyCode, type TerminalGeneratedInput, type TerminalKeyInput } from 'ghostty-webgpu'
import { isAltGraphText, isComposing, isKeypadBegin, isPasteKey, keyText, stroke } from './keys'

const INTERRUPT_CODE = 'KeyC'
const INTERRUPT_LETTER = 'c'
const ASCII_CHARACTER = /^\p{ASCII}$/u
const CONTROL_LETTER = /^Key[A-Z]$/
const KEYPAD_CODE =
  /^Numpad(Enter|Begin|Delete|Down|End|Home|Insert|Left|PageDown|PageUp|Right|Up|[0-9]|Add|Subtract|Multiply|Divide|Decimal)$/
const LAST_FUNCTION_KEY = 25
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

/** The browser's paste shortcut, whose text then arrives as a paste. */
export function isPasteShortcut(event: KeyPress, apple = APPLE): boolean {
  if (!isPasteKey(event) || event.altKey) return false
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
  if (event.metaKey || isAltGraphText(event)) return undefined
  const text = keyText(event.key)
  if (text && !isChord(event, apple)) return undefined
  const code = terminalKeyCode(event)
  if (!text && !NAMED_KEY.test(event.key) && !isKeypadBegin(code)) return undefined
  return {
    ...stroke(code),
    text,
    modifiers: {
      control: event.ctrlKey ? SOME_SIDE : undefined,
      alt: event.altKey ? SOME_SIDE : undefined,
      shift: event.shiftKey ? SOME_SIDE : undefined,
    },
  }
}

/** Resolve explicit Ctrl-letter shortcuts once. Other printable keys need their layout text. */
export function touchKeyText(code: string, control: boolean, text: string): string {
  if (/^F[0-9]+$/.test(code) && Number(code.slice(1)) > LAST_FUNCTION_KEY)
    throw new TypeError('Unsupported function key')
  const named = code === 'Tab' || NAMED_KEY.test(code)
  if (!text && (named || KEYPAD_CODE.test(code))) return ''
  if (!text && control && CONTROL_LETTER.test(code)) return code.slice(-1).toLowerCase()
  if (code && !named && /^[^\p{Cc}\p{Cs}]$/u.test(text)) return text
  throw new TypeError('Supply one character for a printable touch key')
}

/** Ghostty uses a single ASCII character first, falling back to the physical key otherwise. */
export function isInterruptKey({ code, text, modifiers }: TerminalKeyInput): boolean {
  if (!modifiers?.control || modifiers.alt || modifiers.shift) return false
  if (ASCII_CHARACTER.test(text)) return text.toLowerCase() === INTERRUPT_LETTER
  return code === INTERRUPT_CODE
}
