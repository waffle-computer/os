/** On the glass: whoever is in the picker uses a keyboard, so it shows what has focus. */
const KEYBOARD = 'data-wm-keyboard'

const PickerEvent = {
  KeyDown: 'keydown',
  /** The keys that opened the picker are let go in it. */
  KeyUp: 'keyup',
  PointerDown: 'pointerdown',
  FocusIn: 'focusin',
  FocusOut: 'focusout',
} as const

/**
 * Whether the picker shows which card has focus: once a key is pressed or let go in it, until a
 * finger or a mouse presses. `:focus-visible` cannot tell, since a phone's own keyboard counts as
 * one: it would mark the first card of a picker that a finger opened from a terminal.
 */
export class FocusMark {
  readonly #glass: HTMLElement
  readonly #changed: () => void

  constructor(glass: HTMLElement, changed: () => void, signal: AbortSignal) {
    this.#glass = glass
    this.#changed = changed
    for (const key of [PickerEvent.KeyDown, PickerEvent.KeyUp]) {
      glass.addEventListener(key, () => this.#show(true), { signal })
    }
    glass.addEventListener(PickerEvent.PointerDown, () => this.hide(), { signal })
    glass.addEventListener(PickerEvent.FocusIn, changed, { signal })
    glass.addEventListener(PickerEvent.FocusOut, changed, { signal })
  }

  get shown(): boolean {
    return this.#glass.hasAttribute(KEYBOARD)
  }

  hide(): void {
    this.#show(false)
  }

  #show(shown: boolean): void {
    if (this.shown === shown) return
    this.#glass.toggleAttribute(KEYBOARD, shown)
    this.#changed()
  }
}
