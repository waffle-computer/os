import { xkbKeymap } from '../../../src/compositor/xkb-keymap'
import {
  KeyboardStateTracker,
  mapKeyboardCodeToEvdev,
  XkbModBit,
  type ModifierMasks,
} from '../../../src/wm'
import {
  keyCodeOf,
  keyEvent,
  keyOf,
  keypadHeld,
  keypadKeyOf,
  rightAltOf,
  shortcutKeyOf,
  System,
  type Held,
  type Keyboard,
  type SystemValue,
} from '../wm/keyboards'
import { XkbReader } from './xkb-reader'

const RIGHT_ALT = 'AltRight'

/** Types on a keyboard, and reads what an app makes of each press. */
export class Typist {
  keyboard: Keyboard
  takesText = false
  /** How many presses came with a new keymap. */
  keymaps = 0
  readonly tracker: KeyboardStateTracker
  readonly #system: SystemValue
  #reader: { readonly version: number; readonly keymap: XkbReader } | null = null

  constructor(keyboard: Keyboard, system: SystemValue) {
    this.keyboard = keyboard
    this.#system = system
    this.tracker = new KeyboardStateTracker({
      isMac: system === System.Mac,
      takesText: () => this.takesText,
    })
  }

  /** The keymap that apps have. */
  get keymap(): XkbReader {
    const { layout } = this.tracker
    if (this.#reader?.version !== layout.version) {
      this.#reader = { version: layout.version, keymap: new XkbReader(xkbKeymap(layout)) }
    }
    return this.#reader.keymap
  }

  /** What an app gets for the press and what the key typed, or `null` if it types nothing. */
  type(code: string, held: Held = {}): { got: string | null; masks: ModifierMasks } | null {
    const key = keyOf(this.keyboard, this.#system, code, held)
    return key === null ? null : this.press(code, key, held)
  }

  /** The same for a key of the keypad, which always does something. AltGr is not on every keyboard. */
  typeOnKeypad(code: string, { third = false, ...others }: Held = {}) {
    const hasThirdLevel = this.#system === System.Mac || rightAltOf(this.keyboard) === 'AltGraph'
    const held: Held = { ...others, third: third && hasThirdLevel }
    const key = keypadKeyOf(this.keyboard, this.#system, code, held)
    return this.press(code, key, keypadHeld(this.#system, held))
  }

  /**
   * Holds a key of the keypad while it presses and releases another key, and says what an app has at
   * each event: the symbol of the first key, and whether Num Lock is on.
   */
  holdOnKeypad(code: string, [other, otherKey]: readonly [code: string, key: string], held: Held) {
    const key = keypadKeyOf(this.keyboard, this.#system, code, held)
    const whileOther: Held = other.startsWith('Shift') ? { ...held, shift: true } : held
    const { evdev, masks } = this.#down(code, key, held)
    const all = [
      masks,
      this.#down(other, otherKey, whileOther).masks,
      this.tracker.onKeyUp(keyEvent(this.#system, other, otherKey, held))!.masks,
      this.tracker.onKeyUp(keyEvent(this.#system, code, key, held))!.masks,
    ]
    const symbols = all.map((at) => this.keymap.symbol(evdev, at))
    return { symbols, numLock: all.map(({ locked }) => (locked & XkbModBit.Mod2) !== 0) }
  }

  /** Types without a look at what the app gets. */
  typeAll(codes: readonly string[], states: readonly Held[]): void {
    for (const code of codes) {
      for (const held of states) {
        const key = keyOf(this.keyboard, this.#system, code, held)
        if (key !== null) this.#down(code, key, held)
        this.tracker.releaseAll()
      }
    }
  }

  /** What an app gets for a shortcut with the key. */
  shortcut(code: string, held: Held): string | null {
    return this.press(code, shortcutKeyOf(this.keyboard, this.#system, code, held), held).got
  }

  press(code: string, key: string, held: Held = {}) {
    if (held.third && this.#system !== System.Mac) {
      this.tracker.onKeyDown(keyEvent(this.#system, RIGHT_ALT, 'AltGraph', held))
    }
    const { evdev, masks } = this.#down(code, key, held)
    this.tracker.releaseAll()
    const { keymap } = this
    return {
      got: keymap.character(evdev, masks),
      symbol: keymap.symbol(evdev, masks),
      /** The modifiers that the key uses up, which an app does not count as part of a shortcut. */
      used: keymap.used(evdev, masks),
      masks,
    }
  }

  /** Holds the right Alt key while pressing another one, and names what an app has at each event. */
  pressWithRightAlt(code: string) {
    const rightAlt = rightAltOf(this.keyboard)
    const held: Held = rightAlt === 'Alt' ? { alt: true } : { third: true }
    const key = keyOf(this.keyboard, this.#system, code, held) ?? 'Unidentified'
    const alt = this.#down(RIGHT_ALT, rightAlt, held)
    const atAlt = this.keymap.symbol(alt.evdev, alt.masks)
    const { masks } = this.#down(code, key, held)
    const atKey = this.keymap.symbol(alt.evdev, masks)
    const up = this.tracker.onKeyUp(keyEvent(this.#system, code, key, held))!
    const atRelease = this.keymap.symbol(alt.evdev, up.masks)
    this.tracker.releaseAll()
    return {
      symbols: [atAlt, atKey, atRelease],
      modifiers: [alt.masks, masks, up.masks].map(({ depressed }) => depressed),
    }
  }

  #down(code: string, key: string, held: Held): { evdev: number; masks: ModifierMasks } {
    const { version } = this.tracker.layout
    const keyCode = keyCodeOf(this.keyboard, this.#system, code, key)
    const down = this.tracker.onKeyDown(keyEvent(this.#system, code, key, held, keyCode))
    if (!down) throw new Error(`${code} (${mapKeyboardCodeToEvdev(code)}) was held already`)
    if (this.tracker.layout.version !== version) this.keymaps++
    return down
  }
}
