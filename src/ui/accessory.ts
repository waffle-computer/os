import { LayerKind, type CardFooter, type WmFrame } from '../wm'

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

/** On the row: cards draw it where they are, so it is not drawn here. */
const COVERED = 'data-covered'

/**
 * The touch-key row under the stage (coarse pointers only, by the stylesheet). It shows while the
 * frame has a terminal to type into, and stays in place but out of reach while the overview
 * covers the windows, so opening the overview never resizes them. The overview's cards show it
 * under their terminals, where it moves with them. The console may open over the overview: the row
 * is then in use for it, in its own place over the cards. It also stays while `held`: an app in
 * front is about to say whether the on-screen keyboard is for it, which resizes the windows as
 * well, and both belong in one resize.
 */
export class TouchKeys implements CardFooter {
  readonly #row: HTMLElement
  readonly #main: HTMLElement
  readonly #ctrl: HTMLButtonElement
  readonly #buttons: HTMLButtonElement[] = []
  /** Cards draw the row. */
  #onCards = false
  /** The console is open over the windows, and the row types into it. */
  #underConsole = false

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
      this.#buttons.push(button)
      row.append(button)
    }
    this.#ctrl = ctrl
  }

  dispose(): void {
    for (const button of this.#buttons) {
      button.onpointerdown = null
      button.onmousedown = null
      button.onclick = null
      button.remove()
    }
    this.#buttons.length = 0
  }

  controlChanged(armed: boolean): void {
    this.#ctrl.ariaPressed = String(armed)
  }

  height(): number {
    return this.#row.getBoundingClientRect().height
  }

  picture(): HTMLElement | null {
    if (this.#row.offsetHeight === 0) return null
    const picture = this.#row.cloneNode(true) as HTMLElement
    for (const name of ['id', 'role', 'aria-label', 'inert', COVERED]) picture.removeAttribute(name)
    // Scrolled as the row is, which a copy is not.
    picture.style.translate = `${-this.#row.scrollLeft}px`
    return picture
  }

  cover(covered: boolean): void {
    this.#onCards = covered
    this.#drawCovered()
  }

  render(frame: WmFrame, held: boolean): void {
    const shown = frame.keysVisible || (held && !this.#row.hidden)
    if (this.#row.hidden === shown) this.#row.hidden = !shown
    const state = shown ? KeysState.Shown : KeysState.Hidden
    if (this.#main.dataset.keys !== state) this.#main.dataset.keys = state
    const kinds = new Set(frame.layers.map((layer) => layer.kind))
    this.#underConsole = kinds.has(LayerKind.ConsolePanel)
    const suspended = kinds.has(LayerKind.Overview) && !this.#underConsole
    if (this.#row.inert !== suspended) this.#row.inert = suspended
    this.#drawCovered()
  }

  /** The row gives way to the cards' pictures of it, unless it is in use for the console. */
  #drawCovered(): void {
    this.#row.toggleAttribute(COVERED, this.#onCards && !this.#underConsole)
  }
}
