import { isCharacter, type KeyEventLike } from '../../../src/wm'

/** Where the user types, as far as the browser's key events differ. */
export const System = { Linux: 'linux', Windows: 'windows', Mac: 'mac' } as const
export type SystemValue = (typeof System)[keyof typeof System]

/** Marks a dead key in a layout: an accent that waits for its letter. */
const DEAD = '\u2020'
const DEAD_KEY = 'Dead'

/**
 * What a keyboard has on the keys that are not as on a US one: the characters of the key alone,
 * with Shift, with the third level and with both. A space stands for no character.
 */
export interface Keyboard {
  readonly name: string
  readonly systems: readonly SystemValue[]
  readonly keys: Readonly<Record<string, string>>
  /** Caps Lock gives digits, as Shift does. */
  readonly capsShiftsAll?: boolean
  /** What the keypad has between the numbers and their decimals, a point if absent. */
  readonly decimal?: string
  /** Keys that Chromium has a sign's key code for, also away from a Mac. */
  readonly signKeys?: readonly string[]
}

const TOP_ROW = 'KeyQ KeyW KeyE KeyR KeyT KeyY KeyU KeyI KeyO KeyP BracketLeft BracketRight'
const HOME_ROW = 'KeyA KeyS KeyD KeyF KeyG KeyH KeyJ KeyK KeyL Semicolon Quote'
const BOTTOM_ROW = 'KeyZ KeyX KeyC KeyV KeyB KeyN KeyM Comma Period Slash'

/** A row of keys, given as the codes and what each key types, both with spaces in between. */
function row(codes: string, characters: string): Readonly<Record<string, string>> {
  const keys = characters.split(' ')
  return Object.fromEntries(codes.split(' ').map((code, at) => [code, keys[at]!]))
}

const US_KEYS: Readonly<Record<string, string>> = {
  Digit1: '1!',
  Digit2: '2@',
  Digit5: '5%',
  Digit7: '7&',
  Digit8: '8*',
  Digit9: '9(',
  Digit0: '0)',
  Minus: '-_',
  Equal: '=+',
  ...row(TOP_ROW, 'qQ wW eE rR tT yY uU iI oO pP [{ ]}'),
  ...row(HOME_ROW, `aA sS dD fF gG hH jJ kK lL ;: '"`),
  ...row(BOTTOM_ROW, 'zZ xX cC vV bB nN mM ,< .> /?'),
  Backquote: '`~',
  Backslash: '\\|',
}

const AZERTY = { KeyQ: 'aA', KeyW: 'zZ', KeyA: 'qQ', KeyZ: 'wW', Semicolon: 'mM', KeyM: ',?' }

export const US: Keyboard = { name: 'US', systems: Object.values(System), keys: {} }

export const FRENCH_MAC: Keyboard = {
  name: 'French Mac',
  systems: [System.Mac],
  keys: {
    ...AZERTY,
    KeyQ: 'aAæÆ',
    KeyL: 'lL¬|',
    KeyN: `nN${DEAD}`,
    Digit1: '&1',
    Digit2: 'é2ë™',
    Digit5: '(5{[',
    Digit7: 'è7«»',
    Digit8: '!8¡Û',
    Minus: ')°}]',
    Equal: '-_–—',
    BracketLeft: `${DEAD}${DEAD}ôÔ`,
    BracketRight: '$*€¥',
    Comma: ';.…•',
    Period: ':/÷\\',
    Slash: '=+≠±',
    Backquote: '<>≤≥',
    Backslash: '`£@#',
    Quote: 'ù%Ù‰',
  },
}

export const FRENCH: Keyboard = {
  name: 'French',
  systems: [System.Linux, System.Windows],
  capsShiftsAll: true,
  keys: {
    ...AZERTY,
    KeyE: 'eE€',
    Digit1: '&1',
    Digit2: `é2${DEAD}`,
    Digit5: '(5[',
    Digit7: `è7\``,
    Digit8: '_8\\',
    Digit0: 'à0@',
    Minus: ')°]',
    Equal: '=+}',
    BracketLeft: `${DEAD}${DEAD}`,
    BracketRight: '$£¤',
    Quote: 'ù%',
    Comma: ';.',
    Period: ':/',
    Slash: '!§',
    Backquote: '²',
    IntlBackslash: '<>',
  },
}

export const GERMAN: Keyboard = {
  name: 'German',
  systems: [System.Linux, System.Windows],
  decimal: ',',
  keys: {
    KeyQ: 'qQ@',
    KeyE: 'eE€',
    KeyY: 'zZ',
    KeyZ: 'yY',
    KeyM: 'mMµ',
    Digit7: '7/{',
    Digit8: '8([',
    Digit9: '9)]',
    Digit0: '0=}',
    Minus: 'ß?\\',
    Equal: `${DEAD}${DEAD}`,
    BracketLeft: 'üÜ',
    BracketRight: '+*~',
    Semicolon: 'öÖ',
    Quote: 'äÄ',
    Backslash: `#'`,
    IntlBackslash: '<>|',
  },
}

/** Shift gives other letters here, and not the capitals of the key. */
export const SWISS: Keyboard = {
  name: 'Swiss',
  systems: [System.Linux, System.Windows],
  keys: { BracketLeft: 'üè[', Semicolon: 'öé', Quote: 'äà{', KeyY: 'zZ', KeyZ: 'yY' },
}

export const DVORAK: Keyboard = {
  name: 'Dvorak',
  systems: Object.values(System),
  keys: {
    ...row(TOP_ROW, `'" ,< .> pP yY fF gG cC rR lL /? =+`),
    ...row(HOME_ROW, 'aA oO eE uU iI dD hH tT nN sS -_'),
    ...row(BOTTOM_ROW, ';: qQ jJ kK xX bB mM wW vV zZ'),
    Minus: '[{',
    Equal: ']}',
  },
}

/** Shift gives Latin capitals. */
export const HEBREW: Keyboard = {
  name: 'Hebrew',
  systems: Object.values(System),
  keys: {
    ...row(TOP_ROW, `/Q 'W קE רR אT טY וU ןI םO פP ]} [{`),
    ...row(HOME_ROW, 'שA דS גD כF עG יH חJ לK ךL ף: ,"'),
    ...row(BOTTOM_ROW, 'זZ סX בC הV נB מN צM ת> ץ< .?'),
    Digit9: '9)',
    Digit0: '0(',
  },
}

export const RUSSIAN: Keyboard = {
  name: 'Russian',
  systems: Object.values(System),
  keys: {
    ...row(TOP_ROW, 'йЙ цЦ уУ кК еЕ нН гГ шШ щЩ зЗ хХ ъЪ'),
    ...row(HOME_ROW, 'фФ ыЫ вВ аА пП рР оО лЛ дД жЖ эЭ'),
    ...row(BOTTOM_ROW, 'яЯ чЧ сС мМ иИ тТ ьЬ бБ юЮ .,'),
    Backquote: 'ёЁ',
    Digit2: '2"',
    Digit7: '7?',
  },
}

/** The `simple` variant on Linux, where the right Alt key is Alt. */
export const GREEK: Keyboard = {
  name: 'Greek',
  systems: Object.values(System),
  signKeys: ['KeyQ'],
  keys: {
    ...row(TOP_ROW, ';: ςΣ εΕ ρΡ τΤ υΥ θΘ ιΙ οΟ πΠ [{ ]}'),
    ...row(HOME_ROW, `αΑ σΣ δΔ φΦ γΓ ηΗ ξΞ κΚ λΛ ${DEAD}${DEAD} '"`),
    ...row(BOTTOM_ROW, 'ζΖ χΧ ψΨ ωΩ βΒ νΝ μΜ ,< .> /?'),
  },
}

/** The default variant on Linux, where the right Alt key is AltGr. */
export const GREEK_ALTGR: Keyboard = {
  ...GREEK,
  name: 'Greek with AltGr',
  systems: [System.Linux],
  keys: { ...GREEK.keys, KeyQ: ';:·', KeyE: 'εΕ€' },
}

/** Shift gives signs and marks. */
export const ARABIC: Keyboard = {
  name: 'Arabic',
  systems: Object.values(System),
  keys: {
    ...row(TOP_ROW, 'ض\u064e ص\u064b ث\u064f ق\u064c فﻹ غإ ع` ه÷ خ× ح؛ ج< د>'),
    ...row(HOME_ROW, 'ش\u0650 س\u064d ي] ب[ لﻷ اأ تـ ن، م/ ك: ط"'),
    ...row(BOTTOM_ROW, `ئ~ ء\u0652 ؤ} ر{ ﻻﻵ ىآ ة' و, ز. ظ؟`),
    Digit9: '9)',
    Digit0: '0(',
  },
}

export const KEYBOARDS = [
  US,
  FRENCH_MAC,
  FRENCH,
  GERMAN,
  SWISS,
  DVORAK,
  HEBREW,
  RUSSIAN,
  GREEK,
  ARABIC,
]

const THIRD_LEVEL = 2

function swapCase(character: string): string {
  const lower = character.toLowerCase()
  return character === lower ? character.toUpperCase() : lower
}

export interface Held {
  readonly shift?: boolean
  /** AltGr, or Option on a Mac. */
  readonly third?: boolean
  readonly caps?: boolean
  readonly ctrl?: boolean
  readonly alt?: boolean
  readonly meta?: boolean
  readonly numLock?: boolean
}

/** The keys that type characters on this keyboard. */
export function keysOf({ keys }: Keyboard): readonly string[] {
  return Array.from(new Set(Object.keys(US_KEYS).concat(Object.keys(keys))))
}

/** What the key types, `Dead` for an accent, or `null` where the keyboard has nothing. */
export function keyOf(
  { keys, capsShiftsAll }: Keyboard,
  system: SystemValue,
  code: string,
  { shift = false, third = false, caps = false }: Held,
): string | null {
  const characters = Array.from(keys[code] ?? US_KEYS[code] ?? '')
  const shifts = caps && capsShiftsAll ? !shift : shift
  const character = characters[(third ? THIRD_LEVEL : 0) + (shifts ? 1 : 0)]
  if (character === undefined || character === ' ') return null
  if (character === DEAD) return DEAD_KEY
  const isCapital = character !== character.toLowerCase()
  const swapsCase = caps && !capsShiftsAll && !(system === System.Mac && isCapital)
  const swapped = swapsCase ? swapCase(character) : character
  return isCharacter(swapped) ? swapped : character
}

interface KeypadKey {
  readonly types: string
  /** The `key` and the XKB symbol that it has without Num Lock, if not the same. */
  readonly unlocked?: readonly [key: string, symbol: string]
}

/** The keypad of a US keyboard, by `KeyboardEvent.code`. */
export const KEYPAD: Readonly<Record<string, KeypadKey>> = {
  Numpad0: { types: '0', unlocked: ['Insert', 'KP_Insert'] },
  Numpad1: { types: '1', unlocked: ['End', 'KP_End'] },
  Numpad2: { types: '2', unlocked: ['ArrowDown', 'KP_Down'] },
  Numpad3: { types: '3', unlocked: ['PageDown', 'KP_Next'] },
  Numpad4: { types: '4', unlocked: ['ArrowLeft', 'KP_Left'] },
  Numpad5: { types: '5', unlocked: ['Clear', 'KP_Begin'] },
  Numpad6: { types: '6', unlocked: ['ArrowRight', 'KP_Right'] },
  Numpad7: { types: '7', unlocked: ['Home', 'KP_Home'] },
  Numpad8: { types: '8', unlocked: ['ArrowUp', 'KP_Up'] },
  Numpad9: { types: '9', unlocked: ['PageUp', 'KP_Prior'] },
  NumpadDecimal: { types: '.', unlocked: ['Delete', 'KP_Delete'] },
  NumpadComma: { types: ',' },
  NumpadAdd: { types: '+' },
  NumpadSubtract: { types: '-' },
  NumpadMultiply: { types: '*' },
  NumpadDivide: { types: '/' },
  NumpadEqual: { types: '=' },
  NumpadParenLeft: { types: '(' },
  NumpadParenRight: { types: ')' },
}

/** Whether a key with two uses types. A Mac has no Num Lock, and only on Linux Shift works as one. */
function keypadTypes(system: SystemValue, { shift = false, numLock = false }: Held): boolean {
  if (system === System.Mac) return true
  return system === System.Linux ? numLock !== shift : numLock && !shift
}

/** Windows lets go of Shift before a press that it turns around with Num Lock on. */
export function keypadHeld(system: SystemValue, held: Held): Held {
  const isTurned = system === System.Windows && held.numLock && held.shift
  return isTurned ? { ...held, shift: false } : held
}

/** The `key` of a press on the keypad. */
export function keypadKeyOf(
  { decimal = '.' }: Keyboard,
  system: SystemValue,
  code: string,
  held: Held,
): string {
  const { types, unlocked } = KEYPAD[code]!
  if (unlocked && !keypadTypes(system, held)) return unlocked[0]
  return code === 'NumpadDecimal' ? decimal : types
}

const LATIN_LETTER = /^\p{Script=Latin}$/u
/** What has the same key code in all layouts: the capital letter or the digit itself. */
const KEY_CODE_CHARACTER = /^[a-z\d]$/i
const ASCII_SIGN = /^[!-/:-@[-`{-~]$/
/** Stands for the key codes of all signs. No decision depends on which sign it is. */
const SIGN_KEY_CODE = 186

/** The keys with a letter on a US keyboard. */
export const US_LETTER_KEYS = Object.keys(US_KEYS).filter((code) => code.startsWith('Key'))

function plainCharacter({ keys }: Keyboard, code: string): string {
  return Array.from(keys[code] ?? US_KEYS[code] ?? '')[0] ?? ''
}

export function hasLatinLetters(keyboard: Keyboard): boolean {
  return US_LETTER_KEYS.some((code) => LATIN_LETTER.test(plainCharacter(keyboard, code)))
}

/** The keyboard whose characters the shortcuts of this one have. */
export function shortcutKeyboardOf(keyboard: Keyboard): Keyboard {
  return hasLatinLetters(keyboard) ? keyboard : US
}

/** The keys whose shortcuts have a letter. */
export function shortcutKeysOf(keyboard: Keyboard): readonly string[] {
  const letters = shortcutKeyboardOf(keyboard)
  return keysOf(letters).filter((code) => /[a-z]/.test(plainCharacter(letters, code)))
}

function keyCodeOfCharacter(character: string): number {
  if (!KEY_CODE_CHARACTER.test(character)) return SIGN_KEY_CODE
  return character.toUpperCase().charCodeAt(0)
}

/**
 * The `keyCode` of a press that types `key`. Browsers go by the letter or digit of the press, then
 * by that of the key alone, and for the rest by the position on a US keyboard. The signs of a
 * layout with Latin letters have key codes of their own, and on a Mac those of any layout.
 */
export function keyCodeOf(
  keyboard: Keyboard,
  system: SystemValue,
  code: string,
  key: string,
): number {
  const plain = plainCharacter(keyboard, code)
  const us = plainCharacter(US, code)
  const named = [key, plain].filter((character) => KEY_CODE_CHARACTER.test(character))
  if (system === System.Mac) named.push(...[key, plain].filter((sign) => ASCII_SIGN.test(sign)))
  const hasSign = hasLatinLetters(keyboard) || keyboard.signKeys?.includes(code)
  if (hasSign && ASCII_SIGN.test(plain)) named.push(plain)
  return keyCodeOfCharacter(named[0] ?? us)
}

/** The `key` of the right Alt key outside a Mac, which is AltGr where it has characters. */
export function rightAltOf({ keys }: Keyboard): 'Alt' | 'AltGraph' {
  const hasThirdLevel = Object.values(keys).some((all) => Array.from(all).length > THIRD_LEVEL)
  return hasThirdLevel ? 'AltGraph' : 'Alt'
}

/** Stands for the sign or foreign letter that Option makes of a key on a Mac. */
const OPTION_CHARACTER = '√'

/** The `key` of a shortcut, as far as it differs from what the key types. */
export function shortcutKeyOf(
  keyboard: Keyboard,
  system: SystemValue,
  code: string,
  held: Held,
): string {
  if (system === System.Mac && held.alt) return OPTION_CHARACTER
  if (system !== System.Mac || !held.meta) return keyOf(keyboard, system, code, held)!
  // Command turns the layouts of a Mac that have no Latin letters into a US one, and undoes Shift.
  return keyOf(shortcutKeyboardOf(keyboard), system, code, {})!
}

/** Whether the event of a shortcut by itself says which letter it has. */
export function namesLetter(
  keyboard: Keyboard,
  system: SystemValue,
  code: string,
  held: Held,
): boolean {
  const key = shortcutKeyOf(keyboard, system, code, held)
  return keyCodeOf(keyboard, system, code, key) !== SIGN_KEY_CODE
}

/** The event of a key that types, as browsers report it. */
export function keyEvent(
  system: SystemValue,
  code: string,
  key: string,
  held: Held,
  keyCode = keyCodeOfCharacter(key),
): KeyEventLike {
  const { shift = false, third = false, caps = false, numLock = false } = held
  const { ctrl = false, alt = false, meta = false } = held
  const isMac = system === System.Mac
  const states: Readonly<Record<string, boolean>> = {
    CapsLock: caps,
    AltGraph: third && !isMac,
    NumLock: numLock && !isMac,
  }
  return {
    code,
    key,
    keyCode,
    repeat: false,
    isComposing: false,
    altKey: alt || (third && isMac),
    ctrlKey: ctrl,
    shiftKey: shift,
    metaKey: meta,
    getModifierState: (modifier) => states[modifier] ?? false,
  }
}
