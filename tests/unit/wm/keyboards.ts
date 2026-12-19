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
  KeyQ: 'qQ',
  KeyW: 'wW',
  KeyE: 'eE',
  KeyR: 'rR',
  KeyY: 'yY',
  KeyI: 'iI',
  KeyA: 'aA',
  KeyS: 'sS',
  KeyL: 'lL',
  KeyZ: 'zZ',
  KeyX: 'xX',
  KeyC: 'cC',
  KeyV: 'vV',
  KeyN: 'nN',
  KeyM: 'mM',
  BracketLeft: '[{',
  BracketRight: ']}',
  Semicolon: ';:',
  Quote: `'"`,
  Backquote: '`~',
  Backslash: '\\|',
  Comma: ',<',
  Period: '.>',
  Slash: '/?',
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
    KeyQ: `'"`,
    KeyW: ',<',
    KeyE: '.>',
    KeyR: 'pP',
    KeyI: 'cC',
    KeyS: 'oO',
    KeyC: 'jJ',
    KeyV: 'kK',
    KeyX: 'qQ',
    KeyZ: ';:',
    Period: 'vV',
    Comma: 'wW',
    Slash: 'zZ',
    Minus: '[{',
  },
}

/** Shift gives Latin capitals. */
export const HEBREW: Keyboard = {
  name: 'Hebrew',
  systems: Object.values(System),
  keys: {
    KeyQ: '/Q',
    KeyW: `'W`,
    KeyE: 'קE',
    KeyA: 'שA',
    KeyS: 'דS',
    KeyC: 'בC',
    KeyV: 'הV',
    Comma: 'ת>',
    Semicolon: 'ף:',
  },
}

export const KEYBOARDS = [US, FRENCH_MAC, FRENCH, GERMAN, SWISS, DVORAK, HEBREW]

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

/** The event of a key that types, as browsers report it. */
export function keyEvent(
  system: SystemValue,
  code: string,
  key: string,
  { shift = false, third = false, caps = false, ctrl = false, alt = false, meta = false }: Held,
): KeyEventLike {
  const isMac = system === System.Mac
  const states: Readonly<Record<string, boolean>> = { CapsLock: caps, AltGraph: third && !isMac }
  return {
    code,
    key,
    repeat: false,
    isComposing: false,
    altKey: alt || (third && isMac),
    ctrlKey: ctrl,
    shiftKey: shift,
    metaKey: meta,
    getModifierState: (modifier) => states[modifier] ?? false,
  }
}
