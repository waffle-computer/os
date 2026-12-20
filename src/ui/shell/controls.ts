import type { WmPartView } from '../../wm'
import type { ModeContext } from './parts'

type Available<M> = (model: M) => boolean

/** A builder for hosts that want no slot or model updates for an optional control. */
export const noControls = () => ({ update() {}, dispose() {} })

const assigned = new WeakSet<HTMLButtonElement>()
const slots = new WeakSet<Element>()

/** Only a mode's own fields keep their edits. Terminal and IME fields still hand off focus. */
export function modeEditor(doc: Document): HTMLElement | undefined {
  const field = doc.activeElement as HTMLElement | null
  if (!field) return
  if (
    !field.isContentEditable &&
    field.tagName !== 'INPUT' &&
    field.tagName !== 'TEXTAREA' &&
    field.tagName !== 'SELECT'
  )
    return
  for (let node: HTMLElement | null = field; node; node = node.parentElement) {
    if (slots.has(node)) return field
  }
  return
}

interface Control {
  bound(): boolean
  release(): void
  available(): boolean
}

function keepFocus(event: MouseEvent) {
  event.preventDefault()
}

/** A single assigned leaf and its native button registrations. */
export class Controls<M> {
  readonly slot: HTMLElement
  readonly #buttons = new Map<HTMLButtonElement, Control>()
  #view?: WmPartView<M>
  #model: M

  constructor(
    parent: HTMLElement,
    readonly signal: AbortSignal,
    model: M,
    private readonly active: () => boolean,
  ) {
    signal.throwIfAborted()
    this.#model = model
    this.slot = parent.ownerDocument.createElement('div')
    slots.add(this.slot)
    signal.addEventListener(
      'abort',
      () => {
        slots.delete(this.slot)
        this.slot.remove()
        for (const control of this.#buttons.values()) control.release()
      },
      { once: true },
    )
    parent.prepend(this.slot)
  }

  mount<B>(build: (context: ModeContext<M, B>) => WmPartView<M>, bind: B): void {
    const { slot, signal } = this
    signal.throwIfAborted()
    const view = build({ slot, signal, model: this.#model, bind })
    if (signal.aborted) {
      view.dispose()
      signal.throwIfAborted()
    }
    signal.addEventListener('abort', () => view.dispose(), { once: true })
    this.#view = view
    this.update(this.#model)
    signal.throwIfAborted()
  }

  get model(): M {
    return this.#model
  }

  update(model: M): void {
    if (this.signal.aborted) return
    this.#model = model
    this.#view?.update(model)
    for (const [button, control] of this.#buttons) {
      const disabled = !control.available()
      if (button.disabled !== disabled) button.disabled = disabled
    }
  }

  add(
    button: HTMLButtonElement,
    run: (model: M, bound: () => boolean, event: MouseEvent) => void,
    available: Available<M> = () => true,
    register?: () => () => void,
  ): () => void {
    this.signal.throwIfAborted()
    if (!this.slot.contains(button) || assigned.has(button))
      throw new Error('Expected a fresh button in the assigned slot')
    const disabled = button.disabled
    const bound = () => !this.signal.aborted && this.#buttons.get(button) === control
    const click = (event: MouseEvent) => {
      if (this.active() && this.#enabled(button, control)) run(this.#model, bound, event)
    }
    let unregister: (() => void) | undefined
    const release = () => {
      if (this.#buttons.get(button) !== control) return
      this.#buttons.delete(button)
      button.removeEventListener('mousedown', keepFocus)
      button.removeEventListener('click', click)
      unregister?.()
      if (button.disabled !== disabled) button.disabled = disabled
      assigned.delete(button)
    }
    const control: Control = { bound, release, available: () => available(this.#model) }
    assigned.add(button)
    this.#buttons.set(button, control)
    button.addEventListener('mousedown', keepFocus)
    button.addEventListener('click', click)
    unregister = register?.()
    if (!bound()) {
      unregister?.()
      this.signal.throwIfAborted()
      return release
    }
    const unavailable = !control.available()
    if (button.disabled !== unavailable) button.disabled = unavailable
    return release
  }

  enabled(): HTMLButtonElement[] {
    return Array.from(this.#buttons.keys()).filter((button) =>
      this.#enabled(button, this.#buttons.get(button)!),
    )
  }

  #enabled(button: HTMLButtonElement, control: Control): boolean {
    if (!control.bound() || button.disabled || !control.available()) return false
    if (!this.slot.isConnected || !this.slot.contains(button)) return false
    for (let node: HTMLElement | null = button; node; node = node.parentElement) {
      if (node.hidden || node.inert) return false
      if (node === this.slot) break
    }
    return true
  }
}
