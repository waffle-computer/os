import { LayerKind, type WmFrame } from '../wm'

const keys = [
  ['Esc', 'Escape'],
  ['Tab', 'Tab'],
  ['Ctrl'],
  ['Ctrl-C', 'KeyC', true],
  ['Ctrl-D', 'KeyD', true],
  ['↑', 'ArrowUp'],
  ['↓', 'ArrowDown'],
  ['←', 'ArrowLeft'],
  ['→', 'ArrowRight'],
] as const

/** What the touch keys type into: a terminal's view, or what stands in for it while it opens. */
export interface KeyTarget {
  focus(): void
  readonly keys: {
    press(code: string, control?: boolean): unknown
    toggleControl(): void
  }
}

/** `data-keys` on `<main>`: whether the row takes its place at the bottom of the screen. */
const KeysState = {
  Shown: 'shown',
  Hidden: 'hidden',
} as const

/**
 * The touch-key row under the stage (coarse pointers only, by the stylesheet). It shows while the
 * frame has a terminal to type into, and stays in place but out of reach while the overview
 * covers the windows, so opening the overview never resizes them. It also stays while `held`: an
 * app in front is about to say whether the on-screen keyboard is for it, which resizes the windows
 * as well, and both belong in one resize.
 */
export class TouchKeys {
  readonly #row: HTMLElement
  readonly #main: HTMLElement
  readonly #ctrl: HTMLButtonElement

  constructor(row: HTMLElement, main: HTMLElement, view: () => KeyTarget | undefined) {
    this.#row = row
    this.#main = main
    const doc = row.ownerDocument
    const ctrl = doc.createElement('button')
    ctrl.ariaPressed = 'false'
    for (const [label, code, control] of keys) {
      const button = code ? doc.createElement('button') : ctrl
      button.textContent = label
      button.onpointerdown = (event) => event.preventDefault()
      button.onmousedown = (event) => event.preventDefault()
      button.onclick = () => {
        const terminal = view()
        if (!terminal) return
        terminal.focus()
        if (code) terminal.keys.press(code, control)
        else terminal.keys.toggleControl()
      }
      row.append(button)
    }
    this.#ctrl = ctrl
  }

  controlChanged(armed: boolean): void {
    this.#ctrl.ariaPressed = String(armed)
  }

  render(frame: WmFrame, held: boolean): void {
    const shown = frame.keysVisible || (held && !this.#row.hidden)
    if (this.#row.hidden === shown) this.#row.hidden = !shown
    const state = shown ? KeysState.Shown : KeysState.Hidden
    if (this.#main.dataset.keys !== state) this.#main.dataset.keys = state
    const kinds = new Set(frame.layers.map((layer) => layer.kind))
    const suspended = kinds.has(LayerKind.Overview) && !kinds.has(LayerKind.ConsolePanel)
    if (this.#row.inert !== suspended) this.#row.inert = suspended
  }
}
