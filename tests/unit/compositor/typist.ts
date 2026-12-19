import { xkbKeymap } from '../../../src/compositor/xkb-keymap'
import { KeyboardStateTracker, type ModifierMasks } from '../../../src/wm'
import {
  keyCodeOf,
  keyEvent,
  keyOf,
  keypadKeyOf,
  shortcutKeyOf,
  System,
  type Held,
  type Keyboard,
  type SystemValue,
} from '../wm/keyboards'
import { XkbReader } from './xkb-reader'

/** Types on a keyboard, and reads what an app makes of each press. */
export class Typist {
  keyboard: Keyboard
  takesText = false
  readonly tracker: KeyboardStateTracker
  readonly #system: SystemValue

  constructor(keyboard: Keyboard, system: SystemValue) {
    this.keyboard = keyboard
    this.#system = system
    this.tracker = new KeyboardStateTracker({
      isMac: system === System.Mac,
      takesText: () => this.takesText,
    })
  }

  get keymaps(): number {
    return this.tracker.layout.version
  }

  /** What an app gets for the press and what the key typed, or `null` if it types nothing. */
  type(code: string, held: Held = {}): { got: string | null; masks: ModifierMasks } | null {
    const key = keyOf(this.keyboard, this.#system, code, held)
    return key === null ? null : this.press(code, key, held)
  }

  /** The same for a key of the keypad, which always does something. */
  typeOnKeypad(code: string, held: Held = {}) {
    return this.press(code, keypadKeyOf(this.keyboard, this.#system, code, held), held)
  }

  /** What an app gets for a shortcut with the key. */
  shortcut(code: string, held: Held): string | null {
    return this.press(code, shortcutKeyOf(this.keyboard, this.#system, code, held), held).got
  }

  press(code: string, key: string, held: Held = {}) {
    if (held.third && this.#system !== System.Mac) {
      this.tracker.onKeyDown(keyEvent(this.#system, 'AltRight', 'AltGraph', held))
    }
    const keyCode = keyCodeOf(this.keyboard, this.#system, code, key)
    const down = this.tracker.onKeyDown(keyEvent(this.#system, code, key, held, keyCode))!
    const reader = new XkbReader(xkbKeymap(this.tracker.layout))
    const { evdev, masks } = down
    this.tracker.releaseAll()
    return { got: reader.character(evdev, masks), symbol: reader.symbol(evdev, masks), masks }
  }
}
