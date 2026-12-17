const ESC = '\x1b'
const CSI = `${ESC}[`
const SS3 = `${ESC}O`
const ALT_GRAPH = 'AltGraph'
const LETTER = /^[a-z]$/i
const CODE_LETTER = /^Key([A-Z])$/
const CONTROL_MASK = 0x1f
/** A Ctrl chord the browser turns into a paste, which then arrives as text. */
const PASTE_LETTER = 'v'

/** Cursor keys end in this letter: `CSI A`, or `CSI 1;m A` with modifiers. */
const CURSOR_KEYS: Readonly<Record<string, string>> = {
  ArrowUp: 'A',
  ArrowDown: 'B',
  ArrowRight: 'C',
  ArrowLeft: 'D',
  Home: 'H',
  End: 'F',
}

/** F1 to F4 end in this letter: `SS3 P`, or `CSI 1;m P` with modifiers. */
const FUNCTION_KEYS: Readonly<Record<string, string>> = { F1: 'P', F2: 'Q', F3: 'R', F4: 'S' }

/** Editing keys and F5 to F12 send `CSI n ~`, or `CSI n;m ~` with modifiers. */
const TILDE_KEYS: Readonly<Record<string, number>> = {
  Insert: 2,
  Delete: 3,
  PageUp: 5,
  PageDown: 6,
  F5: 15,
  F6: 17,
  F7: 18,
  F8: 19,
  F9: 20,
  F10: 21,
  F11: 23,
  F12: 24,
}

/** F3 with modifiers sends `CSI 13;m ~`, as `CSI 1;m R` would read as a cursor position report. */
const MODIFIED_TILDE_KEYS: Readonly<Record<string, number>> = { F3: 13 }

/** Keys that send one control character, after `ESC` with Alt. */
const CONTROL_KEYS: Readonly<Record<string, string>> = {
  Enter: '\r',
  Backspace: '\x7f',
  Escape: ESC,
}

/** Keys that send one control character with Ctrl, after `ESC` with Alt. */
const CONTROL_CHORD_KEYS: Readonly<Record<string, string>> = { Backspace: '\b' }

/** Apple keyboards type a character with Option, which a terminal leaves to the text. */
const OPTION_TYPES = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? '')

export type KeyPress = Pick<
  KeyboardEvent,
  | 'key'
  | 'code'
  | 'ctrlKey'
  | 'altKey'
  | 'shiftKey'
  | 'metaKey'
  | 'isComposing'
  | 'getModifierState'
>

const isText = (key: string) => Array.from(key).length === 1

/** xterm's modifier parameter: 1, plus 1 for Shift, 2 for Alt and 4 for Ctrl. */
const modifierParameter = ({ shiftKey, altKey, ctrlKey }: KeyPress) =>
  1 + Number(shiftKey) + 2 * Number(altKey) + 4 * Number(ctrlKey)

/** The letter a Ctrl chord names: the key's, else the letter at the key's place. */
function chordLetter({ key, code }: KeyPress): string | undefined {
  if (LETTER.test(key)) return key.toLowerCase()
  return CODE_LETTER.exec(code)?.[1]?.toLowerCase()
}

function controlChord(event: KeyPress): string | undefined {
  if (event.shiftKey) return undefined
  const control = CONTROL_CHORD_KEYS[event.key]
  if (control !== undefined) return control
  const letter = chordLetter(event)
  if (letter === undefined || letter === PASTE_LETTER) return undefined
  return String.fromCharCode(letter.toUpperCase().charCodeAt(0) & CONTROL_MASK)
}

/** A key that ends in a letter: `plain` and the letter, or `CSI 1;m` and the letter with modifiers. */
const finalLetter = (plain: string, letter: string, modifiers: number) =>
  modifiers === 1 ? plain + letter : `${CSI}1;${modifiers}${letter}`

function plainKey(event: KeyPress, optionTypes: boolean): string | undefined {
  const control = CONTROL_KEYS[event.key]
  if (control !== undefined) return event.shiftKey ? undefined : control
  if (!event.altKey || optionTypes || !isText(event.key)) return undefined
  return event.key
}

/**
 * What a terminal in its default keyboard mode sends for a key a line editor uses: Enter,
 * Backspace, Escape, the cursor, editing and function keys, Ctrl with a letter, and Alt with any
 * of these or a character. `undefined` leaves the key to the browser, and text arrives as input.
 */
export function keySequence(event: KeyPress, optionTypes = OPTION_TYPES): string | undefined {
  if (event.isComposing || event.metaKey || event.getModifierState(ALT_GRAPH)) return undefined
  const modifiers = modifierParameter(event)
  const cursor = CURSOR_KEYS[event.key]
  if (cursor) return finalLetter(CSI, cursor, modifiers)
  const tilde =
    TILDE_KEYS[event.key] ?? (modifiers > 1 ? MODIFIED_TILDE_KEYS[event.key] : undefined)
  if (tilde) return modifiers === 1 ? `${CSI}${tilde}~` : `${CSI}${tilde};${modifiers}~`
  const functionKey = FUNCTION_KEYS[event.key]
  if (functionKey) return finalLetter(SS3, functionKey, modifiers)
  const sequence = event.ctrlKey ? controlChord(event) : plainKey(event, optionTypes)
  if (sequence === undefined || !event.altKey) return sequence
  return ESC + sequence
}
