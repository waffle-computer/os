export interface Status {
  readonly text: string
  readonly titleSuffix?: string
  /** Startup progress with no foreground terminal or recovery banner to display it. */
  readonly booting?: boolean
}

type Listener = (status: Status) => void

/** The latest announcement survives presentation changes, independently of WM frames. */
export class StatusLine {
  #value: Status = { text: '' }
  readonly #listeners = new Set<Listener>()

  get(): Status {
    return this.#value
  }

  subscribe(listener: Listener, signal: AbortSignal): void {
    signal.throwIfAborted()
    const deliver = (status: Status) => {
      if (!signal.aborted && status === this.#value) listener(status)
    }
    const remove = () => this.#listeners.delete(deliver)
    this.#listeners.add(deliver)
    signal.addEventListener('abort', remove, { once: true })
    try {
      deliver(this.#value)
    } catch (error) {
      remove()
      signal.removeEventListener('abort', remove)
      throw error
    }
  }

  announce(text: string, titleSuffix?: string, booting = false): void {
    const previous = this.#value
    if (
      text === previous.text &&
      titleSuffix === previous.titleSuffix &&
      booting === previous.booting
    )
      return
    const value = { text, titleSuffix, booting }
    this.#value = value
    for (const listener of Array.from(this.#listeners)) listener(value)
  }
}
