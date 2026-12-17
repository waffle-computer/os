const PageEvent = {
  KeyDown: 'keydown',
  KeyUp: 'keyup',
  Paste: 'paste',
  Input: 'input',
} as const

const PASTE_INPUT_TYPE = 'insertFromPaste'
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
  if (event.isComposing || event.metaKey) return false
  if (event.ctrlKey && !event.getModifierState(ALT_GRAPH)) {
    return event.key === INTERRUPT_KEY && !event.altKey
  }
  return isText(event.key) || EDITING_KEYS.has(event.key)
}

/**
 * Keys pressed and text pasted while nothing on the page has focus, kept for the terminal that is
 * about to open. They are replayed as events, so that terminal encodes them like its own.
 */
export class PageKeys {
  readonly #doc: Document
  readonly #recorded: (() => Event)[] = []
  #recording: AbortController | undefined

  constructor(doc: Document) {
    this.#doc = doc
  }

  /** Starts recording; a recording under way goes on. */
  record(): void {
    if (this.#recording) return
    this.#recording = new AbortController()
    const { signal } = this.#recording
    // The bubble phase: a window manager chord is claimed on the way down and never gets here.
    const key = (event: KeyboardEvent) => this.#key(event)
    this.#doc.addEventListener(PageEvent.KeyDown, key, { signal })
    this.#doc.addEventListener(PageEvent.KeyUp, key, { signal })
    this.#doc.addEventListener(PageEvent.Paste, (event) => this.#paste(event), { signal })
  }

  /** Stops recording and plays what it caught into the element that now has focus. */
  replay(): void {
    const events = this.#stop()
    const target = this.#doc.activeElement
    for (const event of events) target?.dispatchEvent(event())
  }

  /** Stops recording and forgets it: no terminal opened. */
  drop(): void {
    this.#stop()
  }

  #stop(): readonly (() => Event)[] {
    this.#recording?.abort()
    this.#recording = undefined
    return this.#recorded.splice(0)
  }

  #key(event: KeyboardEvent): void {
    if (!this.#unclaimed(event) || !forTerminal(event)) return
    event.preventDefault()
    this.#recorded.push(() => new KeyboardEvent(event.type, event))
  }

  #paste(event: ClipboardEvent): void {
    const data = event.clipboardData?.getData(PLAIN_TEXT)
    if (!data || !this.#unclaimed(event)) return
    event.preventDefault()
    const init = { data, inputType: PASTE_INPUT_TYPE, bubbles: true }
    this.#recorded.push(() => new InputEvent(PageEvent.Input, init))
  }

  /** An event with no focused element to take it lands on the page itself. */
  #unclaimed({ defaultPrevented, target }: Event): boolean {
    if (defaultPrevented) return false
    return target === this.#doc.body || target === this.#doc.documentElement
  }
}
