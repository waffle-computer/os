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

/** What the right Alt key is on a layout, as `KeyboardEvent.key` has it. */
export const RightAlt = { Alt: 'Alt', ThirdLevel: 'AltGraph' } as const
export type RightAltValue = (typeof RightAlt)[keyof typeof RightAlt]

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
  /**
   * It comes with the Command key of a Mac. `character` may then be the one without Shift, and on a
   * layout without Latin letters it is that of a US keyboard.
   */
  readonly hasCommand: boolean
  /** What the right Alt key is, if it is held. */
  readonly rightAlt: RightAltValue | null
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

/** What the keypad types on a US keyboard, whatever else is held. Other ones have a comma, say. */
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
/** Leaves out the marks too, such as accents, which layouts with Latin letters also have. */
const FOREIGN_LETTER = /^[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]$/u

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

/** Whether two keys have the same character, or a dead key both, whatever the case. */
function isSame(one: string | null, other: string | null): boolean {
  if (one === null || other === null) return one === other
  return lowerCase(one) === lowerCase(other)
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
  Object.entries(US_KEYS)
    .concat(Object.entries(US_KEYPAD).map(([code, key]) => [code, key + key]))
    .map(([code, keys]) => [code, usCharacters(keys)]),
)

/** The keys of the keypad that type characters, by `KeyboardEvent.code`. */
export const KEYPAD_KEYS: readonly string[] = Object.keys(US_KEYPAD)

/** What decides whether the digits of the keypad type, as bits of an index into `KeypadTypes`. */
export const KeypadState = { Shift: 1 << 0, NumLock: 1 << 1 } as const
/** In which states they type. In the others they move the cursor. */
export type KeypadTypes = readonly boolean[]
/** As on Linux, where Shift turns Num Lock around. */
const WITH_NUM_LOCK: KeypadTypes = [false, true, true, false]
/** As on a Mac, which has no Num Lock. */
const WITHOUT_NUM_LOCK: KeypadTypes = [true, true, true, true]

interface LearnedKey {
  readonly characters: (string | null)[]
  /** The levels that a press has shown, as bits. The others are guesses. */
  seen: number
}

/** The scripts that letters tell layouts apart by, most of them as Unicode names them. */
const Letters = {
  Latin: 'Latin',
  Arabic: 'Arabic',
  Cyrillic: 'Cyrillic',
  Greek: 'Greek',
  Hebrew: 'Hebrew',
  Other: 'other',
} as const
type LettersValue = (typeof Letters)[keyof typeof Letters]
const FOREIGN_SCRIPTS = [Letters.Arabic, Letters.Cyrillic, Letters.Greek, Letters.Hebrew].map(
  (script) => [script, new RegExp(`^\\p{Script=${script}}$`, 'u')] as const,
)

/** What the presses of one layout have in common. `null` is what none of them has shown. */
interface Traits {
  readonly letters: LettersValue | null
  readonly rightAlt: RightAltValue | null
}
const NO_TRAITS: Traits = { letters: null, rightAlt: null }

/** All that presses have shown of one layout. What they have not is as on a US keyboard. */
interface LearnedLayout {
  readonly keys: Map<string, LearnedKey>
  traits: Traits
}

const newLayout = (): LearnedLayout => ({ keys: new Map(), traits: NO_TRAITS })

function charactersOf(layout: LearnedLayout, code: string): KeyCharacters | undefined {
  return layout.keys.get(code)?.characters ?? US_LAYOUT.get(code)
}

/** What is known of the same layout after it has shown `news` as well. */
function withNews(traits: Traits, news: Traits): Traits {
  return {
    letters: news.letters ?? traits.letters,
    rightAlt: news.rightAlt ?? traits.rightAlt,
  }
}

function agree<T>(one: T | null, other: T | null): boolean {
  return one === null || other === null || one === other
}

/**
 * Which letters the layout of a press has, or `null` if the press leaves that open. Layouts without
 * Latin letters give them too, with Shift, Caps Lock or Command, but only where a US keyboard does.
 */
function lettersOf({ code, level, character, hasCommand }: TypedKey): LettersValue | null {
  if (!character || level & KeyLevel.Third) return null
  if (FOREIGN_LETTER.test(character)) {
    return FOREIGN_SCRIPTS.find(([, letter]) => letter.test(character))?.[0] ?? Letters.Other
  }
  if (!LATIN_LETTER.test(character)) return null
  const isPlain = level === KeyLevel.Base && !hasCommand
  const isOfUs = US_LAYOUT.get(code)![KeyLevel.Base] === lowerCase(character)
  return isPlain || !isOfUs ? Letters.Latin : null
}

/** Whether a US keyboard has the character of the press there too, or the press has none. */
function isOfUs({ code, level, character, hasCommand }: TypedKey): boolean {
  if (character === undefined) return true
  const has = (at: number) => isSame(US_LAYOUT.get(code)![at]!, character)
  return has(level) || (hasCommand && has(level & ~KeyLevel.Shift))
}

/** Whether `layout` has shown nothing that a press contradicts. Without `press`, only `traits` count. */
function fits(layout: LearnedLayout, traits: Traits, press?: TypedKey): boolean {
  if (!agree(layout.traits.letters, traits.letters)) return false
  if (!agree(layout.traits.rightAlt, traits.rightAlt)) return false
  return !press || !hasShownOther(layout, press)
}

/** Whether the layout has shown something else on the key. */
function hasShownOther(layout: LearnedLayout, press: TypedKey): boolean {
  const { code, level, character, hasCommand } = press
  if (character === undefined || hasCommand) return false
  const key = layout.keys.get(code)
  if (!key || (key.seen & (1 << level)) === 0) return false
  return !isSame(key.characters[level]!, character)
}

/**
 * The layout in use. After `press`, the characters of the group it returns have what the browser
 * said the press typed.
 *
 * A layout stays in use until a press contradicts it. All that was learned of it then goes at once,
 * because nothing says how much of it the next layout has too.
 */
export class KeyboardLayout {
  /** What the typed group has. */
  #typed = newLayout()
  /**
   * The layout in use. It is the typed one, or one that has shown nothing but what a US keyboard has.
   * The typed one then stays for a user who goes back to it.
   */
  #current = this.#typed
  /** The same for every layout, since this is up to the system. */
  #keypadTypes: KeypadTypes
  #group: LayoutGroupValue = LayoutGroup.Typed
  /** The last press was an accent, which the next character may come with. */
  #hasAccent = false
  #version = 0

  constructor(hasNumLock = true) {
    this.#keypadTypes = hasNumLock ? WITH_NUM_LOCK : WITHOUT_NUM_LOCK
  }

  /** Changes with everything that a keymap shows. */
  get version(): number {
    return this.#version
  }

  /** The right Alt key is AltGr. Until the layout in use shows what it is, it stays as it was. */
  get hasThirdLevelKey(): boolean {
    const rightAlt = this.#current.traits.rightAlt ?? this.#typed.traits.rightAlt
    return rightAlt === RightAlt.ThirdLevel
  }

  /** What a key types in a group, or `undefined` for a key that types no characters. */
  characters(code: string, group: LayoutGroupValue): KeyCharacters | undefined {
    return group === LayoutGroup.Typed ? charactersOf(this.#typed, code) : US_LAYOUT.get(code)
  }

  pressRightAlt(rightAlt: RightAltValue): void {
    this.#follow({ letters: null, rightAlt }, rightAlt === RightAlt.Alt)
  }

  /** When the digits and the decimal key of the keypad type. */
  get keypadTypes(): KeypadTypes {
    return this.#keypadTypes
  }

  /** Takes note of whether the keypad typed in this mix of `KeypadState`. */
  pressKeypad(state: number, isTyping: boolean): void {
    if (this.#keypadTypes[state] === isTyping) return
    this.#keypadTypes = this.#keypadTypes.with(state, isTyping)
    this.#version++
  }

  /** The group for a press. Where no group has its character, the typed one learns it. */
  press(press: TypedKey): LayoutGroupValue {
    const { code, isShortcut, character, rightAlt } = press
    if (!US_LAYOUT.has(code)) return this.#group
    const hasAccent = this.#hasAccent
    this.#hasAccent = character === null && !isShortcut
    const letters = hasAccent ? null : lettersOf(press)
    this.#follow({ letters, rightAlt }, isOfUs(press), hasAccent ? undefined : press)
    this.#group = isShortcut ? this.#shortcutGroup(press) : this.#typingGroup(press, hasAccent)
    return this.#group
  }

  /** Finds out which layout is in use, from what a press shows of it. */
  #follow(shown: Traits, isOfUs: boolean, press?: TypedKey): void {
    const { hasThirdLevelKey } = this
    if (!fits(this.#current, shown, press)) this.#current = newLayout()
    const traits = withNews(this.#current.traits, shown)
    const isTyped = this.#current === this.#typed || !isOfUs
    if (isTyped && !fits(this.#typed, traits, press)) this.#replaceTyped()
    if (isTyped) this.#current = this.#typed
    this.#current.traits = withNews(this.#current.traits, traits)
    if (hasThirdLevelKey !== this.hasThirdLevelKey) this.#version++
  }

  #replaceTyped(): void {
    this.#typed = this.#current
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
    const shown = character ?? charactersOf(this.#current, code)![level] ?? null
    if (shown === null) return null
    const { letters } = this.#current.traits
    const isForeign = letters !== null && letters !== Letters.Latin
    const isMissing = isForeign && !isThird && LATIN_LETTER.test(us)
    return lowerCase(isMissing || FOREIGN_CHARACTER.test(shown) ? us : shown)
  }

  #typingGroup({ code, level, character }: TypedKey, hasAccent: boolean): LayoutGroupValue {
    if (character === undefined) return this.#group
    const known = this.#findGroup((group) => this.characters(code, group)![level] === character)
    if (known === undefined) this.#learn(code, level, character)
    // A letter that came with an accent is not what the key types by itself.
    if (!hasAccent) this.#noteSeen(code, level, character)
    return known ?? LayoutGroup.Typed
  }

  #noteSeen(code: string, level: number, character: string | null): void {
    const key = this.#keyOf(this.#current, code)
    if (key.characters[level] === character) key.seen |= 1 << level
  }

  /** The group that has the character of the shortcut on the key, best also without Shift. */
  #shortcutGroup(press: TypedKey): LayoutGroupValue {
    const { code, level, hasCommand } = press
    const wanted = this.shortcutCharacter(press)
    if (wanted === null) return this.#group
    const unshifted = level & ~KeyLevel.Shift
    const has = (group: LayoutGroupValue, at: number) =>
      isSame(this.characters(code, group)![at]!, wanted)
    const known =
      this.#findGroup((group) => has(group, level) && has(group, unshifted)) ??
      this.#findGroup((group) => has(group, level) || (hasCommand && has(group, unshifted)))
    if (known !== undefined) return known
    this.#learn(code, level, givesCapitals(level) ? (otherCase(wanted) ?? wanted) : wanted)
    return LayoutGroup.Typed
  }

  /** Stays with the group in use if it can, since apps hear of each change. */
  #findGroup(matches: (group: LayoutGroupValue) => boolean): LayoutGroupValue | undefined {
    return matches(this.#group) ? this.#group : GROUPS.find(matches)
  }

  #keyOf({ keys }: LearnedLayout, code: string): LearnedKey {
    const known = keys.get(code)
    if (known) return known
    const key = { characters: US_LAYOUT.get(code)!.slice(), seen: 0 }
    keys.set(code, key)
    return key
  }

  #learn(code: string, level: number, character: string | null): void {
    const key = this.#keyOf(this.#typed, code)
    key.characters[level] = character
    key.seen &= ~(1 << level)
    for (const [other, guess] of guessOthers(level, character)) {
      if ((key.seen & (1 << other)) === 0) key.characters[other] = guess
    }
    this.#version++
  }
}
