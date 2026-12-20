const ClipboardDomEvent = {
  Paste: 'paste',
  Copy: 'copy',
} as const

const PLAIN_TEXT_MIME = 'text/plain'

export interface DocumentClipboardCallbacks {
  readonly acceptsInput: (target: EventTarget | null) => boolean
  readonly onPasteText: (text: string) => void
  readonly onPasteDone: () => void
  readonly onCopy: () => void
}

/** Binds document-local `paste` and `copy` listeners for each live desktop document. */
export class DocumentClipboard {
  readonly #callbacks: DocumentClipboardCallbacks
  readonly #docs = new Map<Document, AbortController>()
  #disposed = false

  constructor(callbacks: DocumentClipboardCallbacks) {
    this.#callbacks = callbacks
  }

  bind(doc: Document): void {
    if (this.#disposed || this.#docs.has(doc)) return
    const controller = new AbortController()
    const { signal } = controller
    this.#docs.set(doc, controller)
    doc.addEventListener(
      ClipboardDomEvent.Paste,
      (event) => {
        if (!this.#callbacks.acceptsInput(event.target)) return
        const text = event.clipboardData?.getData(PLAIN_TEXT_MIME)
        if (typeof text === 'string') this.#callbacks.onPasteText(text)
        this.#callbacks.onPasteDone()
      },
      { signal },
    )
    doc.addEventListener(
      ClipboardDomEvent.Copy,
      (event) => {
        if (!this.#callbacks.acceptsInput(event.target)) return
        this.#callbacks.onCopy()
      },
      { signal },
    )
  }

  unbind(doc: Document): void {
    const controller = this.#docs.get(doc)
    if (!controller) return
    this.#docs.delete(doc)
    controller.abort()
  }

  dispose(): void {
    this.#disposed = true
    for (const controller of this.#docs.values()) controller.abort()
    this.#docs.clear()
  }
}
