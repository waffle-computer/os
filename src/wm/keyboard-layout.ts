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

/** Letters of a Latin alphabet, and the signs and digits that all scripts share. */
const LATIN_LAYOUT_CHARACTER = /^[\p{Script=Latin}\p{Script=Common}]$/u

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
  #group: LayoutGroupValue = LayoutGroup.Typed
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

  /** The group for a press. Where no group has its character, the typed one learns it. */
  press({ code, level, character, isShortcut }: TypedKey): LayoutGroupValue {
    if (!US_LAYOUT.has(code)) return this.#group
    this.#group = isShortcut
      ? this.#shortcutGroup(code, level, character)
      : this.#typingGroup(code, level, character)
    return this.#group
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

  /**
   * Apps look shortcuts up by Latin letters. Browsers differ in what they say of Shift and Caps
   * Lock here, so any level of the key will do.
   */
  #shortcutGroup(
    code: string,
    level: number,
    character: string | null | undefined,
  ): LayoutGroupValue {
    if (!character || !LATIN_LAYOUT_CHARACTER.test(character)) return this.#latinGroup(code)
    const wanted = character.toLowerCase()
    const known = this.#findGroup((group) =>
      this.characters(code, group)!.some((other) => other?.toLowerCase() === wanted),
    )
    if (known !== undefined) return known
    const isLetter = otherCase(character) !== null
    this.#learn(code, isLetter ? level & KeyLevel.Third : level, isLetter ? wanted : character)
    return LayoutGroup.Typed
  }

  #latinGroup(code: string): LayoutGroupValue {
    const plain = this.characters(code, this.#group)![KeyLevel.Base] ?? null
    const isForeign = plain !== null && !LATIN_LAYOUT_CHARACTER.test(plain)
    return isForeign ? LayoutGroup.Us : this.#group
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
