import type { OutputView, WindowView } from '../engine/frame'

export interface TabBarActions {
  select(id: string): void
  newTerminal(): void
}

const ACTIVE_CLASS = 'is-active'
/** The `data-action` of the trailing new-terminal button. */
const NEW_TERMINAL_ACTION = 'new-terminal'

/** Today's phone window switcher, rendered from the frame. */
export class TabBar {
  readonly element: HTMLElement
  readonly #doc: Document
  readonly #actions: TabBarActions
  readonly #signal: AbortSignal
  readonly #buttons = new Map<string, HTMLButtonElement>()
  readonly #newTerminal: HTMLButtonElement

  constructor(doc: Document, actions: TabBarActions, signal: AbortSignal) {
    this.#doc = doc
    this.#actions = actions
    this.#signal = signal
    const bar = doc.createElement('div')
    bar.className = 'wos-mobile-switcher'
    bar.setAttribute('role', 'tablist')
    bar.setAttribute('aria-label', 'Open windows')
    bar.hidden = true
    const newTerminal = doc.createElement('button')
    newTerminal.type = 'button'
    newTerminal.className = 'wos-switch-new-term'
    newTerminal.dataset.action = NEW_TERMINAL_ACTION
    newTerminal.textContent = '+ Term'
    newTerminal.addEventListener('click', () => actions.newTerminal(), { signal })
    bar.append(newTerminal)
    this.element = bar
    this.#newTerminal = newTerminal
  }

  render(output: OutputView, windows: ReadonlyMap<string, WindowView>): void {
    const live = new Set(output.windowIds)
    for (const [id, button] of Array.from(this.#buttons)) {
      if (live.has(id)) continue
      button.remove()
      this.#buttons.delete(id)
    }
    this.element.hidden = !output.tabBarVisible
    if (!output.tabBarVisible) return
    for (const [index, id] of output.windowIds.entries()) {
      const view = windows.get(id)
      if (view) this.#place(this.#button(id), view, output.activeId === id, index)
    }
    if (this.element.children[output.windowIds.length] !== this.#newTerminal) {
      this.element.append(this.#newTerminal)
    }
  }

  #button(id: string): HTMLButtonElement {
    const existing = this.#buttons.get(id)
    if (existing) return existing
    const button = this.#doc.createElement('button')
    button.type = 'button'
    button.className = 'wos-switch-btn'
    button.dataset.windowId = id
    button.addEventListener('click', () => this.#actions.select(id), { signal: this.#signal })
    this.#buttons.set(id, button)
    return button
  }

  #place(button: HTMLButtonElement, view: WindowView, active: boolean, index: number): void {
    if (button.textContent !== view.label) button.textContent = view.label
    if (button.classList.contains(ACTIVE_CLASS) !== active) {
      button.classList.toggle(ACTIVE_CLASS, active)
    }
    const ref = this.element.children[index] ?? null
    if (ref !== button) this.element.insertBefore(button, ref)
  }
}
