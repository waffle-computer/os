/**
 * What the keys of the user's keyboard type. The browser only says what each press typed, so the
 * layout starts as a US one and learns from there.
 */

/** What changes the character of a key, as bits of an index into `KeyCharacters`. */
export const KeyLevel = { Base: 0, Shift: 1 << 0, Third: 1 << 1, Caps: 1 << 2 } as const
export const KEY_LEVELS = 1 << 3

/** The character at each level. `null` is a dead key, which types nothing by itself. */
export type KeyCharacters = readonly (string | null)[]

/** The two layouts that a keymap has at once. */
export const LayoutGroup = {
  /** What the user types. */
  Typed: 0,
  /** Never changes, so shortcuts work on a layout without Latin letters. */
  Us: 1,
} as const
export type LayoutGroupValue = (typeof LayoutGroup)[keyof typeof LayoutGroup]
const GROUPS = Object.values(LayoutGroup)

export interface TypedKey {
  /** As `KeyboardEvent.code`. */
  readonly code: string
  readonly level: number
  /** What the press typed, `null` for nothing, or `undefined` if the browser does not say. */
  readonly character: string | null | undefined
  /** It comes with Control, Alt or Meta, so its character may not be what the key types. */
  readonly isShortcut: boolean
  /**
   * The Latin letter that the browser has for the key in its own shortcuts. On a layout without
   * Latin letters it is the one at that position of a US keyboard.
   */
  readonly shortcutLetter: string | null
  /** `character` may be the one without Shift, also where Shift is held. */
  readonly mayOmitShift: boolean
}

/** What a US keyboard types with each key, alone and with Shift. Space is the same with both. */
const US_KEYS: Readonly<Record<string, string>> = {
  Digit1: '1!',
  Digit2: '2@',
  Digit3: '3#',
  Digit4: '4$',
  Digit5: '5%',
  Digit6: '6^',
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
  KeyT: 'tT',
  KeyY: 'yY',
  KeyU: 'uU',
  KeyI: 'iI',
  KeyO: 'oO',
  KeyP: 'pP',
  BracketLeft: '[{',
  BracketRight: ']}',
  KeyA: 'aA',
  KeyS: 'sS',
  KeyD: 'dD',
  KeyF: 'fF',
  KeyG: 'gG',
  KeyH: 'hH',
  KeyJ: 'jJ',
  KeyK: 'kK',
  KeyL: 'lL',
  Semicolon: ';:',
  Quote: `'"`,
  Backquote: '`~',
  Backslash: '\\|',
  IntlBackslash: '<>',
  KeyZ: 'zZ',
  KeyX: 'xX',
  KeyC: 'cC',
  KeyV: 'vV',
  KeyB: 'bB',
  KeyN: 'nN',
  KeyM: 'mM',
  Comma: ',<',
  Period: '.>',
  Slash: '/?',
  IntlRo: '\\_',
  IntlYen: '¥|',
  Space: '  ',
}

/** What the keypad types on a US keyboard, with Num Lock on. Other ones have a comma, say. */
const US_KEYPAD: Readonly<Record<string, string>> = {
  Numpad0: '0',
  Numpad1: '1',
  Numpad2: '2',
  Numpad3: '3',
  Numpad4: '4',
  Numpad5: '5',
  Numpad6: '6',
  Numpad7: '7',
  Numpad8: '8',
  Numpad9: '9',
  NumpadDecimal: '.',
  NumpadComma: ',',
  NumpadAdd: '+',
  NumpadSubtract: '-',
  NumpadMultiply: '*',
  NumpadDivide: '/',
  NumpadEqual: '=',
  NumpadParenLeft: '(',
  NumpadParenRight: ')',
}

const LATIN_LETTER = /^\p{Script=Latin}$/u
/** Neither a Latin letter nor one of the signs and digits that all scripts share. */
const FOREIGN_CHARACTER = /^[^\p{Script=Latin}\p{Script=Common}]$/u

function isSingle(text: string): boolean {
  return Array.from(text).length === 1
}

/** The other case of a letter, or `null` for what has no such single character. */
function otherCase(character: string): string | null {
  const lower = character.toLowerCase()
  const upper = character.toUpperCase()
  if (lower === upper || !isSingle(lower) || !isSingle(upper)) return null
  return character === lower ? upper : lower
}

/** Compares what a shortcut has, whatever the case. `İ` has no single lower one, and stays. */
function lowerCase(character: string): string {
  const lower = character.toLowerCase()
  return isSingle(lower) ? lower : character
}

function isUpperCase(character: string): boolean {
  return character !== character.toLowerCase()
}

/** Whether Shift and Caps Lock, of which either undoes the other, ask for a capital letter. */
function givesCapitals(level: number): boolean {
  const isShifted = (level & KeyLevel.Shift) !== 0
  const isLocked = (level & KeyLevel.Caps) !== 0
  return isShifted !== isLocked
}

type Guess = readonly [level: number, character: string | null]

/**
 * What the key most likely types with other states of Shift and Caps Lock. Both give capitals for a
 * letter, and Caps Lock changes nothing else.
 */
function guessCases(level: number, character: string | null): readonly Guess[] {
  const withCaps = level ^ KeyLevel.Caps
  const other = character === null ? null : otherCase(character)
  if (character === null || other === null) return [[withCaps, character]]
  if (isUpperCase(character) === givesCapitals(level)) {
    return [
      [withCaps, other],
      [level ^ KeyLevel.Shift, other],
      [withCaps ^ KeyLevel.Shift, character],
    ]
  }
  // Shift gives another letter here. With Caps Lock on, it may also be a Mac, where both add up.
  return level & KeyLevel.Caps ? [] : [[withCaps, other]]
}

/** The same, and for the third level, which most keys do not have. */
function guessOthers(level: number, character: string | null): readonly Guess[] {
  const guesses = guessCases(level, character)
  if (level & KeyLevel.Third) return guesses
  const known: readonly Guess[] = [[level, character]]
  return guesses.concat(
    known.concat(guesses).map(([other, guess]) => [other | KeyLevel.Third, guess] as const),
  )
}

function usCharacters(keys: string): KeyCharacters {
  const [plain, shifted] = Array.from(keys) as [string, string]
  return Array.from({ length: KEY_LEVELS }, (_, level) => {
    const character = level & KeyLevel.Shift ? shifted : plain
    const hasCaps = (level & KeyLevel.Caps) !== 0
    return (hasCaps ? otherCase(character) : null) ?? character
  })
}

const US_LAYOUT: ReadonlyMap<string, KeyCharacters> = new Map(
  Object.entries(US_KEYS).map(([code, keys]) => [code, usCharacters(keys)]),
)

/** The keys that type characters, by `KeyboardEvent.code`. */
export const CHARACTER_KEYS: readonly string[] = Object.keys(US_KEYS)

interface LearnedKey {
  readonly characters: (string | null)[]
  /** The levels that a press has shown, as bits. The others are guesses. */
  seen: number
}

/**
 * The layout in use. After `press`, the characters of the group it returns have what the browser
 * said the press typed.
 */
export class KeyboardLayout {
  readonly #learned = new Map<string, LearnedKey>()
  readonly #keypad = new Map(Object.entries(US_KEYPAD))
  #group: LayoutGroupValue = LayoutGroup.Typed
  #lacksLatin = false
  #hasThirdLevelKey = false
  #version = 0

  /** Changes with everything that a keymap shows. */
  get version(): number {
    return this.#version
  }

  /** The right Alt key is AltGr. */
  get hasThirdLevelKey(): boolean {
    return this.#hasThirdLevelKey
  }

  addThirdLevelKey(): void {
    if (this.#hasThirdLevelKey) return
    this.#hasThirdLevelKey = true
    this.#version++
  }

  /** What a key types in a group, or `undefined` for a key that types no characters. */
  characters(code: string, group: LayoutGroupValue): KeyCharacters | undefined {
    const learned = group === LayoutGroup.Typed ? this.#learned.get(code) : undefined
    return learned?.characters ?? US_LAYOUT.get(code)
  }

  /** What each keypad key types, by `KeyboardEvent.code`. It is the same in both groups. */
  get keypad(): ReadonlyMap<string, string> {
    return this.#keypad
  }

  /** The group for a press. Where no group has its character, the typed one learns it. */
  press(press: TypedKey): LayoutGroupValue {
    const { code, level, character, isShortcut } = press
    if (!US_LAYOUT.has(code)) {
      this.#pressKeypad(code, character)
      return this.#group
    }
    this.#noteScript(press)
    this.#group = isShortcut
      ? this.#shortcutGroup(press)
      : this.#typingGroup(code, level, character)
    return this.#group
  }

  #pressKeypad(code: string, character: string | null | undefined): void {
    const known = this.#keypad.get(code)
    if (known === undefined || !character || character === known) return
    this.#keypad.set(code, character)
    this.#version++
  }

  /**
   * The character by which apps and browsers know a shortcut with this key, in lower case. That is a
   * Latin letter where the browser names one, or where the layout has none and a US keyboard does.
   */
  shortcutCharacter({ code, level, character, shortcutLetter }: TypedKey): string | null {
    const us = US_LAYOUT.get(code)?.[level]
    if (!us) return null
    if (character && LATIN_LETTER.test(character)) return lowerCase(character)
    const isThird = (level & KeyLevel.Third) !== 0
    if (shortcutLetter !== null && !isThird) return shortcutLetter
    const shown = character ?? this.characters(code, this.#group)![level] ?? null
    if (shown === null) return null
    const isMissing = this.#lacksLatin && !isThird && LATIN_LETTER.test(us)
    return lowerCase(isMissing || FOREIGN_CHARACTER.test(shown) ? us : shown)
  }

  /** Remembers whether the layout in use has Latin letters. With Shift, also a Hebrew one does. */
  #noteScript({ level, character, isShortcut }: TypedKey): void {
    if (!character || level & KeyLevel.Third) return
    if (FOREIGN_CHARACTER.test(character)) this.#lacksLatin = true
    if (isShortcut || level !== KeyLevel.Base) return
    if (LATIN_LETTER.test(character)) this.#lacksLatin = false
  }

  #typingGroup(
    code: string,
    level: number,
    character: string | null | undefined,
  ): LayoutGroupValue {
    if (character === undefined) return this.#group
    const known = this.#findGroup((group) => this.characters(code, group)![level] === character)
    if (known === LayoutGroup.Us) return known
    if (known === undefined) this.#learn(code, level, character)
    this.#keyOf(code).seen |= 1 << level
    return LayoutGroup.Typed
  }

  /** The group that has the character of the shortcut on the key, best also without Shift. */
  #shortcutGroup(press: TypedKey): LayoutGroupValue {
    const { code, level, mayOmitShift } = press
    const wanted = this.shortcutCharacter(press)
    if (wanted === null) return this.#group
    const unshifted = level & ~KeyLevel.Shift
    const has = (group: LayoutGroupValue, at: number) =>
      lowerCase(this.characters(code, group)![at] ?? '') === wanted
    const known =
      this.#findGroup((group) => has(group, level) && has(group, unshifted)) ??
      this.#findGroup((group) => has(group, level) || (mayOmitShift && has(group, unshifted)))
    if (known !== undefined) return known
    this.#learn(code, level, givesCapitals(level) ? (otherCase(wanted) ?? wanted) : wanted)
    return LayoutGroup.Typed
  }

  /** Stays with the group in use if it can, since apps hear of each change. */
  #findGroup(matches: (group: LayoutGroupValue) => boolean): LayoutGroupValue | undefined {
    return matches(this.#group) ? this.#group : GROUPS.find(matches)
  }

  /** What the typed layout has on a key, which starts as the US one. */
  #keyOf(code: string): LearnedKey {
    const known = this.#learned.get(code)
    if (known) return known
    const key = { characters: US_LAYOUT.get(code)!.slice(), seen: 0 }
    this.#learned.set(code, key)
    return key
  }

  #learn(code: string, level: number, character: string | null): void {
    const key = this.#keyOf(code)
    // A press that differs from an earlier one is of another layout, so nothing seen still counts.
    if (key.seen & (1 << level)) key.seen = 0
    key.characters[level] = character
    for (const [other, guess] of guessOthers(level, character)) {
      if ((key.seen & (1 << other)) === 0) key.characters[other] = guess
    }
    this.#version++
  }
}
