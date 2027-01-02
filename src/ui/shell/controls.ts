export interface ModeContext<Model, Bindings> {
  readonly slot: HTMLElement
  readonly signal: AbortSignal
  readonly model: Model
  readonly bind: Bindings
}

export interface ControlView<M> {
  update(model: M): void
  dispose(): void
}

export type ControlBuilder<M, B> = (context: ModeContext<M, B>) => ControlView<M>

type Available<M> = (model: M) => boolean

/** A builder for hosts that want no slot or model updates for an optional control. */
export const noControls = () => ({ update() {}, dispose() {} })

const ELEMENT_NODE = 1
const BUTTON_TAG = 'BUTTON'
const SlotEvent = {
  Click: 'click',
  MouseDown: 'mousedown',
} as const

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

interface Control<M> {
  bound(): boolean
  release(): void
  available(): boolean
  run(model: M, event: MouseEvent): void
}

interface CapturedClick<M> {
  readonly button: HTMLButtonElement
  readonly control: Control<M>
}

function elementFromTarget(target: EventTarget | null): HTMLElement | null {
  if (!target || typeof target !== 'object') return null
  if ('nodeType' in target && target.nodeType === ELEMENT_NODE) return target as HTMLElement
  if ('parentElement' in target)
    return (target as { parentElement: HTMLElement | null }).parentElement
  return null
}

function findRegisteredButton<M>(
  target: EventTarget | null,
  slot: HTMLElement,
  buttons: ReadonlyMap<HTMLButtonElement, Control<M>>,
): HTMLButtonElement | undefined {
  for (let node = elementFromTarget(target); node; node = node.parentElement) {
    if (node.tagName === BUTTON_TAG) {
      const button = node as HTMLButtonElement
      return buttons.has(button) ? button : undefined
    }
    if (node === slot) return undefined
  }
  return undefined
}

/** A single assigned leaf and its native button registrations. */
export class Controls<M> {
  readonly slot: HTMLElement
  readonly #buttons = new Map<HTMLButtonElement, Control<M>>()
  readonly #capturedClicks = new WeakMap<Event, CapturedClick<M>>()
  #view?: ControlView<M>
  #model: M
  #delegated = false
  readonly #onMouseDown = (event: MouseEvent) => {
    if (findRegisteredButton(event.target, this.slot, this.#buttons)) event.preventDefault()
  }
  readonly #onClickCapture = (event: MouseEvent) => {
    const button = findRegisteredButton(event.target, this.slot, this.#buttons)
    if (!button) return
    const control = this.#buttons.get(button)
    if (control) this.#capturedClicks.set(event, { button, control })
  }
  readonly #onClick = (event: MouseEvent) => {
    const captured = this.#capturedClicks.get(event)
    if (!captured) return
    this.#capturedClicks.delete(event)
    const { button, control } = captured
    if (this.#buttons.get(button) !== control) return
    if (this.active() && this.#enabled(button, control)) control.run(this.#model, event)
  }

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
        this.#dropDelegated()
        slots.delete(this.slot)
        this.slot.remove()
        for (const control of this.#buttons.values()) control.release()
      },
      { once: true },
    )
    parent.prepend(this.slot)
  }

  mount<B>(build: ControlBuilder<M, B>, bind: B): void {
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
    let unregister: (() => void) | undefined
    const release = () => {
      if (this.#buttons.get(button) !== control) return
      this.#buttons.delete(button)
      unregister?.()
      if (button.disabled !== disabled) button.disabled = disabled
      assigned.delete(button)
    }
    const control: Control<M> = {
      bound,
      release,
      available: () => available(this.#model),
      run: (model, event) => run(model, bound, event),
    }
    assigned.add(button)
    this.#buttons.set(button, control)
    this.#ensureDelegated()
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

  #ensureDelegated(): void {
    if (this.#delegated) return
    this.#delegated = true
    this.slot.addEventListener(SlotEvent.MouseDown, this.#onMouseDown)
    this.slot.addEventListener(SlotEvent.Click, this.#onClickCapture, true)
    this.slot.addEventListener(SlotEvent.Click, this.#onClick)
  }

  #dropDelegated(): void {
    if (!this.#delegated) return
    this.#delegated = false
    this.slot.removeEventListener(SlotEvent.MouseDown, this.#onMouseDown)
    this.slot.removeEventListener(SlotEvent.Click, this.#onClickCapture, true)
    this.slot.removeEventListener(SlotEvent.Click, this.#onClick)
  }

  #enabled(button: HTMLButtonElement, control: Control<M>): boolean {
    if (!control.bound() || button.disabled || !control.available()) return false
    if (!this.slot.isConnected || !this.slot.contains(button)) return false
    for (let node: HTMLElement | null = button; node; node = node.parentElement) {
      if (node.hidden || node.inert) return false
      if (node === this.slot) break
    }
    return true
  }
}
