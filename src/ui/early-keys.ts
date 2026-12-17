const FieldEvent = {
  KeyDown: 'keydown',
  KeyUp: 'keyup',
  Paste: 'paste',
  Input: 'input',
  CompositionEnd: 'compositionend',
} as const

const InputType = {
  Text: 'insertText',
  Paste: 'insertFromPaste',
} as const
type InputType = (typeof InputType)[keyof typeof InputType]

/** What both a terminal and the field before it take typing with. */
const FIELD_TAG = 'textarea'
const PLAIN_TEXT = 'text/plain'
const INTERRUPT_KEY = 'c'
const ALT_GRAPH = 'AltGraph'

/** Keys without text that edit a command line. Function keys and the rest stay the browser's. */
const EDITING_KEYS: ReadonlySet<string> = new Set([
  'Enter',
  'Backspace',
  'Delete',
  'Tab',
  'Escape',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
])

const isText = (key: string) => Array.from(key).length === 1

/**
 * Whether a terminal would take this key. Shortcuts stay the browser's, so a slow page can still
 * be reloaded; `Ctrl+C` is the one a shell needs, to take back what was just typed.
 */
function forTerminal(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.isComposing || event.metaKey) return false
  if (event.ctrlKey && !event.getModifierState(ALT_GRAPH)) {
    return event.key === INTERRUPT_KEY && !event.altKey
  }
  return isText(event.key) || EDITING_KEYS.has(event.key)
}

/**
 * Takes the keyboard for a terminal that has no view yet: an unseen field holds focus while nothing
 * else on the page wants it. What it catches is replayed into the view as events, so the terminal
 * encodes it like its own typing.
 */
export class EarlyKeys {
  readonly #host: HTMLElement
  readonly #caught: (() => Event)[] = []
  #field: HTMLTextAreaElement | undefined

  constructor(host: HTMLElement) {
    this.#host = host
  }

  /** A terminal is opening. Whatever already has focus keeps it, and then nothing is caught. */
  catch(): void {
    const { activeElement, body } = this.#host.ownerDocument
    if (this.#field || (activeElement && activeElement !== body)) return
    this.#field = this.#createField()
    this.#host.append(this.#field)
    this.#field.focus({ preventScroll: true })
  }

  /** The view in `mount` is open, and has focus if it was free: it takes all that was caught. */
  replay(mount: Element): void {
    const events = this.#stop()
    const input = mount.querySelector(FIELD_TAG)
    for (const event of events) input?.dispatchEvent(event())
  }

  /** No terminal opened. */
  drop(): void {
    this.#stop()
  }

  #stop(): readonly (() => Event)[] {
    this.#field?.remove()
    this.#field = undefined
    return this.#caught.splice(0)
  }

  #createField(): HTMLTextAreaElement {
    const field = this.#host.ownerDocument.createElement(FIELD_TAG)
    field.className = 'sr-only'
    field.setAttribute('aria-label', 'Terminal input')
    // A phone's keyboard opens for a terminal, not for this.
    field.inputMode = 'none'
    const key = (event: KeyboardEvent) => this.#key(event)
    field.addEventListener(FieldEvent.KeyDown, key)
    field.addEventListener(FieldEvent.KeyUp, key)
    field.addEventListener(FieldEvent.Paste, (event) => {
      event.preventDefault()
      this.#text(event.clipboardData?.getData(PLAIN_TEXT), InputType.Paste)
    })
    // Text that no key press carried: an input method's, or an emoji picker's.
    field.addEventListener(FieldEvent.CompositionEnd, ({ data }) =>
      this.#text(data, InputType.Text),
    )
    field.addEventListener(FieldEvent.Input, (event) => {
      const { data, inputType } = event as InputEvent
      if (inputType === InputType.Text) this.#text(data, InputType.Text)
    })
    return field
  }

  #key(event: KeyboardEvent): void {
    if (!forTerminal(event)) return
    event.preventDefault()
    this.#caught.push(() => new KeyboardEvent(event.type, event))
  }

  #text(data: string | null | undefined, inputType: InputType): void {
    if (!data) return
    this.#caught.push(() => new InputEvent(FieldEvent.Input, { data, inputType, bubbles: true }))
  }
}
