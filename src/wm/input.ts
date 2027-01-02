import type { WindowRect } from './contract'
import {
  KEYPAD_KEYS,
  KeyboardLayout,
  KeyLevel,
  KeypadState,
  LayoutGroup,
  RightAlt,
  type LayoutGroupValue,
  type RightAltValue,
  type TypedKey,
} from './keyboard-layout'
import { isCharacter, NO_CHARACTER_KEY, typesWithOption } from '../option-key'

export const KeyForwardResult = {
  Ignored: 'ignored',
  Consumed: 'consumed',
  KeepDefault: 'keep-default',
} as const

export type KeyForwardResultValue = (typeof KeyForwardResult)[keyof typeof KeyForwardResult]

export interface Affine2D {
  readonly a: number
  readonly b: number
  readonly c: number
  readonly d: number
  readonly e: number
  readonly f: number
}

export const IDENTITY_AFFINE: Affine2D = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }

export interface HitTestableSurface {
  readonly id: string
  readonly width: number
  readonly height: number
  readonly transform: Affine2D
  readonly inputRegion: readonly WindowRect[] | null
}

export interface HitTestResult {
  readonly id: string
  readonly localX: number
  readonly localY: number
}

export function invertAffinePoint(
  matrix: Affine2D,
  pageX: number,
  pageY: number,
): { x: number; y: number } | null {
  const det = matrix.a * matrix.d - matrix.b * matrix.c
  if (Math.abs(det) < 1e-9) return null
  const tx = pageX - matrix.e
  const ty = pageY - matrix.f
  return {
    x: (matrix.d * tx - matrix.c * ty) / det,
    y: (-matrix.b * tx + matrix.a * ty) / det,
  }
}

function pointInRect(x: number, y: number, r: WindowRect): boolean {
  return x >= r.x && y >= r.y && x < r.x + r.width && y < r.y + r.height
}

function pointInInputRegion(
  x: number,
  y: number,
  width: number,
  height: number,
  region: readonly WindowRect[] | null,
): boolean {
  if (x < 0 || y < 0 || x >= width || y >= height) return false
  if (region === null) return true
  for (const rect of region) {
    if (pointInRect(x, y, rect)) return true
  }
  return false
}

/**
 * Hit tests surfaces ordered bottom-to-top, returning the topmost surface whose
 * inverse-transformed local coordinates fall within its committed input region.
 */
export function hitTestSurfaces(
  surfacesBottomToTop: readonly HitTestableSurface[],
  pageX: number,
  pageY: number,
): HitTestResult | null {
  for (let i = surfacesBottomToTop.length - 1; i >= 0; i--) {
    const surface = surfacesBottomToTop[i]!
    const local = invertAffinePoint(surface.transform, pageX, pageY)
    if (!local) continue
    if (pointInInputRegion(local.x, local.y, surface.width, surface.height, surface.inputRegion)) {
      return { id: surface.id, localX: local.x, localY: local.y }
    }
  }
  return null
}

// Standard Linux evdev keycodes (input-event-codes.h) for DOM KeyboardEvent.code.
export const DOM_CODE_TO_EVDEV: Readonly<Record<string, number>> = {
  Escape: 1,
  Digit1: 2,
  Digit2: 3,
  Digit3: 4,
  Digit4: 5,
  Digit5: 6,
  Digit6: 7,
  Digit7: 8,
  Digit8: 9,
  Digit9: 10,
  Digit0: 11,
  Minus: 12,
  Equal: 13,
  Backspace: 14,
  Tab: 15,
  KeyQ: 16,
  KeyW: 17,
  KeyE: 18,
  KeyR: 19,
  KeyT: 20,
  KeyY: 21,
  KeyU: 22,
  KeyI: 23,
  KeyO: 24,
  KeyP: 25,
  BracketLeft: 26,
  BracketRight: 27,
  Enter: 28,
  ControlLeft: 29,
  KeyA: 30,
  KeyS: 31,
  KeyD: 32,
  KeyF: 33,
  KeyG: 34,
  KeyH: 35,
  KeyJ: 36,
  KeyK: 37,
  KeyL: 38,
  Semicolon: 39,
  Quote: 40,
  Backquote: 41,
  ShiftLeft: 42,
  Backslash: 43,
  KeyZ: 44,
  KeyX: 45,
  KeyC: 46,
  KeyV: 47,
  KeyB: 48,
  KeyN: 49,
  KeyM: 50,
  Comma: 51,
  Period: 52,
  Slash: 53,
  ShiftRight: 54,
  NumpadMultiply: 55,
  AltLeft: 56,
  Space: 57,
  CapsLock: 58,
  F1: 59,
  F2: 60,
  F3: 61,
  F4: 62,
  F5: 63,
  F6: 64,
  F7: 65,
  F8: 66,
  F9: 67,
  F10: 68,
  NumLock: 69,
  ScrollLock: 70,
  Numpad7: 71,
  Numpad8: 72,
  Numpad9: 73,
  NumpadSubtract: 74,
  Numpad4: 75,
  Numpad5: 76,
  Numpad6: 77,
  NumpadAdd: 78,
  Numpad1: 79,
  Numpad2: 80,
  Numpad3: 81,
  Numpad0: 82,
  NumpadDecimal: 83,
  IntlBackslash: 86,
  F11: 87,
  F12: 88,
  IntlRo: 89,
  NumpadEnter: 96,
  ControlRight: 97,
  NumpadDivide: 98,
  PrintScreen: 99,
  AltRight: 100,
  Home: 102,
  ArrowUp: 103,
  PageUp: 104,
  ArrowLeft: 105,
  ArrowRight: 106,
  End: 107,
  ArrowDown: 108,
  PageDown: 109,
  Insert: 110,
  Delete: 111,
  NumpadEqual: 117,
  Pause: 119,
  NumpadComma: 121,
  IntlYen: 124,
  MetaLeft: 125,
  MetaRight: 126,
  ContextMenu: 127,
  NumpadParenLeft: 179,
  NumpadParenRight: 180,
  F13: 183,
  F14: 184,
  F15: 185,
  F16: 186,
  F17: 187,
  F18: 188,
  F19: 189,
  F20: 190,
  F21: 191,
  F22: 192,
  F23: 193,
  F24: 194,
}

export function mapKeyboardCodeToEvdev(code: string): number | null {
  return DOM_CODE_TO_EVDEV[code] ?? null
}

export const XkbModBit = {
  Shift: 1 << 0,
  Lock: 1 << 1,
  Control: 1 << 2,
  Mod1: 1 << 3,
  Mod2: 1 << 4,
  Mod4: 1 << 6,
  /** The third level: AltGr, or Option on a Mac where it types a character. */
  Mod5: 1 << 7,
} as const

export interface KeyEventLike {
  readonly code: string
  readonly key: string
  readonly keyCode: number
  readonly repeat: boolean
  readonly isComposing: boolean
  readonly altKey: boolean
  readonly ctrlKey: boolean
  readonly shiftKey: boolean
  readonly metaKey: boolean
  getModifierState(modifier: string): boolean
}

export interface ModifierMasks {
  readonly depressed: number
  readonly latched: number
  readonly locked: number
  readonly group: number
}

const RIGHT_ALT_CODE = 'AltRight'
const RIGHT_ALT_ROLES = Object.values(RightAlt)
const KEYPAD_CODES = new Set(KEYPAD_KEYS)
/** The keys of the keypad with two uses. */
const NUM_LOCK_CODE = /^Numpad(\d|Decimal)$/
/** What `KeyboardEvent.key` is for them while they do not type. */
const CURSOR_KEYS: ReadonlySet<string> = new Set([
  'Insert',
  'End',
  'ArrowDown',
  'PageDown',
  'ArrowLeft',
  'Clear',
  'ArrowRight',
  'Home',
  'ArrowUp',
  'PageUp',
  'Delete',
])
/** What `KeyboardEvent.keyCode` is for the keys with Latin letters, which is their capital. */
const LETTER_KEY_CODES = { First: 65, Last: 90 } as const
const SHORTCUT_MODIFIERS = XkbModBit.Control | XkbModBit.Mod1 | XkbModBit.Mod4

function levelOf({ depressed, locked }: ModifierMasks): number {
  const shift = depressed & XkbModBit.Shift ? KeyLevel.Shift : 0
  const third = depressed & XkbModBit.Mod5 ? KeyLevel.Third : 0
  const caps = locked & XkbModBit.Lock ? KeyLevel.Caps : 0
  return shift | third | caps
}

/** Whether a key of the keypad with two uses types, or `null` if the press is no such key. */
function typesOnKeypad({ code, key }: KeyEventLike): boolean | null {
  if (!NUM_LOCK_CODE.test(code)) return null
  if (isCharacter(key)) return true
  return CURSOR_KEYS.has(key) ? false : null
}

/**
 * The letter that browsers look up their own shortcuts by. `keyCode` has it whatever the layout, and
 * also where a modifier changes what `key` is.
 */
function shortcutLetterOf({ keyCode }: KeyEventLike): string | null {
  const isLetter = keyCode >= LETTER_KEY_CODES.First && keyCode <= LETTER_KEY_CODES.Last
  return isLetter ? String.fromCharCode(keyCode).toLowerCase() : null
}

/** The modifier keys that are down, and what they do. */
export interface HeldModifiers {
  readonly codes: readonly (readonly [code: string, evdev: number])[]
  readonly masks: ModifierMasks
}

const COMMAND_CODES = ['MetaLeft', 'MetaRight']
/** The keys that can have each modifier. Alt is also the key of the third level. */
const MODIFIER_KEYS: readonly (readonly [bit: number, codes: readonly string[]])[] = [
  [XkbModBit.Shift, ['ShiftLeft', 'ShiftRight']],
  [XkbModBit.Control, ['ControlLeft', 'ControlRight']],
  [XkbModBit.Mod1 | XkbModBit.Mod5, ['AltLeft', RIGHT_ALT_CODE]],
  [XkbModBit.Mod4, COMMAND_CODES],
]
const MODIFIER_CODES = new Set(MODIFIER_KEYS.flatMap(([, codes]) => codes))

const bitsOf = (modifiers: typeof MODIFIER_KEYS): number =>
  modifiers.reduce((bits, [bit]) => bits | bit, 0)

const withoutModifiers = (group: LayoutGroupValue): ModifierMasks => ({
  depressed: 0,
  latched: 0,
  locked: 0,
  group,
})

export interface KeyboardStateOptions {
  readonly isMac: boolean
  /** Whether what is typed goes into a text field, so Option types every character it can. */
  readonly takesText: () => boolean
}

/** What a press or release changes for an app. Each key is named by its evdev code. */
interface KeyChange<Key> {
  /** Keys that count as let go before this, since the browser would not tell of it. */
  readonly ended: readonly number[]
  readonly evdev: Key
  readonly masks: ModifierMasks
}

export interface KeyPress extends KeyChange<number> {
  /** Whether the key also counts as let go right after this. */
  readonly isOver: boolean
}

/** The keys that are held, and what the keyboard types. */
export class KeyboardStateTracker {
  readonly layout: KeyboardLayout
  readonly #options: KeyboardStateOptions
  readonly #heldCodes = new Map<string, number>()
  /** The last key, if its press was over at once. Only its repeats are presses too. */
  #repeatable: string | null = null
  /** What the right Alt key was at its last press, if the browser said so. */
  #rightAlt: RightAltValue | null = null
  #group: LayoutGroupValue = LayoutGroup.Typed
  /** As of the last press or release. */
  #masks = withoutModifiers(LayoutGroup.Typed)

  constructor(options: KeyboardStateOptions) {
    this.#options = options
    this.layout = new KeyboardLayout(!options.isMac)
  }

  get heldKeycodes(): number[] {
    return Array.from(this.#heldCodes.values())
  }

  get masks(): ModifierMasks {
    return this.#masks
  }

  /**
   * What can go along to the next window. Other keys stay behind: a Mac does not tell of their
   * release while Command is down, so one could stay held for good.
   */
  get heldModifiers(): HeldModifiers {
    const held = this.#modifiersWithKeys()
    const codes = Array.from(this.#heldCodes).filter(([code]) => MODIFIER_CODES.has(code))
    // A modifier from before the first press here has no key to let go of.
    const depressed = this.#masks.depressed & bitsOf(held)
    return { codes, masks: { ...this.#masks, depressed } }
  }

  #modifiersWithKeys(): typeof MODIFIER_KEYS {
    return MODIFIER_KEYS.filter(([, codes]) => codes.some((code) => this.#heldCodes.has(code)))
  }

  /** Goes on with modifiers from before `releaseAll`. */
  hold({ codes, masks }: HeldModifiers): void {
    for (const [code, evdev] of codes) this.#heldCodes.set(code, evdev)
    this.#masks = masks
  }

  /** The layout has the character of the press by the time this returns. */
  onKeyDown(event: KeyEventLike): KeyPress | null {
    const { code, key, repeat } = event
    const evdev = mapKeyboardCodeToEvdev(code)
    const isOver = this.#hidesRelease(event)
    if (evdev === null || (repeat && !(isOver && code === this.#repeatable))) return null
    if (!isOver && this.#heldCodes.has(code)) return null
    const ended = this.#endHiddenReleases(event)
    if (!isOver) this.#heldCodes.set(code, evdev)
    if (!MODIFIER_CODES.has(code)) this.#repeatable = isOver ? code : null
    if (code === RIGHT_ALT_CODE) this.#pressRightAlt(key)
    const masks = this.#pressKeypad(event, this.deriveModifiers(event))
    this.#group = this.layout.press(this.#typedKey(event, masks))
    this.#masks = { ...masks, group: this.#group }
    return { ended, evdev, masks: this.#masks, isOver }
  }

  /** Has the layout learn when the keypad types. Returns the modifiers with which it does. */
  #pressKeypad(event: KeyEventLike, masks: ModifierMasks): ModifierMasks {
    const isTyping = typesOnKeypad(event)
    if (isTyping === null) return masks
    const hasNumLock = (masks.locked & XkbModBit.Mod2) !== 0
    // Num Lock alone always types. Windows lets go of Shift before a press that it turned around.
    const isTurned = hasNumLock && !isTyping
    const depressed = isTurned ? masks.depressed | XkbModBit.Shift : masks.depressed
    const shift = depressed & XkbModBit.Shift ? KeypadState.Shift : 0
    this.layout.pressKeypad(shift | (hasNumLock ? KeypadState.NumLock : 0), isTyping)
    return { ...masks, depressed }
  }

  #pressRightAlt(key: string): void {
    this.#rightAlt = RIGHT_ALT_ROLES.find((role) => role === key) ?? null
    if (this.#rightAlt) this.layout.pressRightAlt(this.#rightAlt)
  }

  #typedKey(event: KeyEventLike, masks: ModifierMasks): TypedKey {
    return {
      code: event.code,
      level: KEYPAD_CODES.has(event.code) ? KeyLevel.Base : levelOf(masks),
      character: this.#characterOf(event, masks),
      isShortcut: (masks.depressed & SHORTCUT_MODIFIERS) !== 0,
      shortcutLetter: shortcutLetterOf(event),
      hasCommand: this.#options.isMac && event.metaKey,
      rightAlt: this.#heldCodes.has(RIGHT_ALT_CODE) ? this.#rightAlt : null,
    }
  }

  /** What a press typed, `null` for an accent that waits for a letter, or `undefined` if unknown. */
  #characterOf({ key }: KeyEventLike, { depressed }: ModifierMasks): string | null | undefined {
    // A Mac names the character that Option makes, also where Option is the Alt of a shortcut.
    if (this.#options.isMac && depressed & XkbModBit.Mod1) return undefined
    if (key === NO_CHARACTER_KEY) return null
    return isCharacter(key) ? key : undefined
  }

  /** The character that a shortcut with this key has, which may not be the one at its position. */
  shortcutCharacter(event: KeyEventLike): string | null {
    return this.layout.shortcutCharacter(this.#typedKey(event, this.deriveModifiers(event)))
  }

  /**
   * `evdev` is `null` for a key whose press was not told of here. It may still end a modifier that
   * the press of another key told of.
   */
  onKeyUp(event: KeyEventLike): KeyChange<number | null> | null {
    const evdev = this.#heldCodes.get(event.code) ?? null
    this.#heldCodes.delete(event.code)
    const before = this.#masks
    this.#masks = this.#releaseModifiers(event)
    const ended = this.#endHiddenReleases(event)
    const { depressed, locked } = this.#masks
    const hasSameMasks = depressed === before.depressed && locked === before.locked
    if (evdev === null && ended.length === 0 && hasSameMasks) return null
    return { ended, evdev, masks: this.#masks }
  }

  /**
   * While Command is down, a Mac tells of no release but that of the modifier keys. An app repeats
   * a held key until it hears of its release, so none counts as held then. The browser's repeats
   * are presses instead, and end when the key is let go.
   */
  #hidesRelease({ code, metaKey }: KeyEventLike): boolean {
    return this.#options.isMac && metaKey && !MODIFIER_CODES.has(code)
  }

  /** Ends the keys that were held before Command. Its own release does so if its press was missed. */
  #endHiddenReleases({ code, metaKey }: KeyEventLike): readonly number[] {
    if (!this.#options.isMac || !(metaKey || COMMAND_CODES.includes(code))) return []
    const keys = Array.from(this.#heldCodes).filter(([held]) => !MODIFIER_CODES.has(held))
    for (const [held] of keys) this.#heldCodes.delete(held)
    return keys.map(([, evdev]) => evdev)
  }

  /** A release brings in no modifier. The event also has those that were left behind on entry. */
  #releaseModifiers(event: KeyEventLike): ModifierMasks {
    const known = MODIFIER_KEYS.filter(([bit]) => this.#masks.depressed & bit)
    const allowed = bitsOf(known) | bitsOf(this.#modifiersWithKeys())
    const masks = this.deriveModifiers(event)
    return { ...masks, depressed: masks.depressed & allowed }
  }

  releaseAll(): { releasedKeycodes: number[]; masks: ModifierMasks } {
    const releasedKeycodes = Array.from(this.#heldCodes.values())
    this.#heldCodes.clear()
    this.#repeatable = null
    this.#masks = withoutModifiers(this.#group)
    return { releasedKeycodes, masks: this.#masks }
  }

  deriveModifiers(event: KeyEventLike): ModifierMasks {
    const isThirdLevel = this.#isThirdLevel(event)
    // Windows holds Control down along with AltGr, and only the event says that it does not count.
    const isHeld = (...codes: readonly string[]) =>
      !isThirdLevel && codes.some((code) => this.#heldCodes.has(code))
    const isOption = isThirdLevel && this.#options.isMac
    let depressed = isThirdLevel ? XkbModBit.Mod5 : 0
    if (event.shiftKey || this.#heldCodes.has('ShiftLeft') || this.#heldCodes.has('ShiftRight')) {
      depressed |= XkbModBit.Shift
    }
    if (event.ctrlKey || isHeld('ControlLeft', 'ControlRight')) depressed |= XkbModBit.Control
    if ((event.altKey && !isOption) || isHeld('AltLeft', RIGHT_ALT_CODE)) {
      depressed |= XkbModBit.Mod1
    }
    if (event.metaKey || isHeld(...COMMAND_CODES)) depressed |= XkbModBit.Mod4

    let locked = 0
    if (event.getModifierState('CapsLock')) locked |= XkbModBit.Lock
    if (event.getModifierState('NumLock')) locked |= XkbModBit.Mod2
    return { depressed, latched: 0, locked, group: this.#group }
  }

  #isThirdLevel(event: KeyEventLike): boolean {
    const { isMac, takesText } = this.#options
    if (isMac) return typesWithOption(event, takesText())
    if (event.getModifierState(RightAlt.ThirdLevel)) return true
    return this.layout.hasThirdLevelKey && this.#heldCodes.has(RIGHT_ALT_CODE)
  }
}

const utf8Encoder = new TextEncoder()

export function utf16OffsetToUtf8Bytes(text: string, utf16Offset: number): number {
  const clamped = Math.max(0, Math.min(text.length, utf16Offset))
  return utf8Encoder.encode(text.slice(0, clamped)).byteLength
}

export function utf8BytesToUtf16Offset(text: string, targetBytes: number): number {
  if (targetBytes <= 0) return 0
  let bytes = 0
  let utf16 = 0
  for (const ch of text) {
    const chBytes = utf8Encoder.encode(ch).byteLength
    if (bytes + chBytes > targetBytes) break
    bytes += chBytes
    utf16 += ch.length
  }
  return utf16
}

export function utf16RangeToUtf8(
  text: string,
  startUtf16: number,
  endUtf16: number,
): { startByte: number; endByte: number } {
  const start = Math.max(0, Math.min(text.length, startUtf16))
  const end = Math.max(start, Math.min(text.length, endUtf16))
  return {
    startByte: utf16OffsetToUtf8Bytes(text, start),
    endByte: utf16OffsetToUtf8Bytes(text, end),
  }
}

export interface TextInputCommit {
  readonly serial: number
  readonly preeditText: string | null
  readonly preeditBeginByte: number
  readonly preeditEndByte: number
  readonly commitText: string | null
  readonly deleteBeforeBytes: number
  readonly deleteAfterBytes: number
}

/**
 * Guards IME composition state against late DOM events after focus changes.
 */
export class TextInputSession {
  #focusGeneration = 0
  #activeWindowId: string | null = null
  #serial = 0

  get activeWindowId(): string | null {
    return this.#activeWindowId
  }

  get focusGeneration(): number {
    return this.#focusGeneration
  }

  enter(windowId: string): number {
    this.#focusGeneration++
    this.#activeWindowId = windowId
    return this.#focusGeneration
  }

  leave(): void {
    this.#focusGeneration++
    this.#activeWindowId = null
  }

  emitPreedit(generation: number, text: string, cursorUtf16: number): TextInputCommit | null {
    if (generation !== this.#focusGeneration || this.#activeWindowId === null) return null
    const bytePos = utf16OffsetToUtf8Bytes(text, cursorUtf16)
    return {
      serial: ++this.#serial,
      preeditText: text,
      preeditBeginByte: bytePos,
      preeditEndByte: bytePos,
      commitText: null,
      deleteBeforeBytes: 0,
      deleteAfterBytes: 0,
    }
  }

  emitCommit(
    generation: number,
    commitText: string,
    deleteBeforeBytes = 0,
    deleteAfterBytes = 0,
  ): TextInputCommit | null {
    if (generation !== this.#focusGeneration || this.#activeWindowId === null) return null
    return {
      serial: ++this.#serial,
      preeditText: null,
      preeditBeginByte: 0,
      preeditEndByte: 0,
      commitText,
      deleteBeforeBytes,
      deleteAfterBytes,
    }
  }
}
