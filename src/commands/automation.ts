import { Source, type Caller } from './contract'

export const PAUSED = 'Desktop automation is stopped. Click Resume on the desktop to continue.'
export const UNAVAILABLE = 'Desktop automation is unavailable.'

export interface Activity {
  readonly text: string
  readonly stopped: boolean
  readonly pending: boolean
}

type Observer = (activity: Activity) => void

/** Stop retires the signal captured at admission, even if Resume follows immediately. */
export class Automation {
  readonly #listeners = new Set<Observer>()
  #generation = new AbortController()
  #text = ''
  #pending = 0

  constructor(private readonly terminalTitle: (id: string) => string | undefined) {}

  get signal() {
    return this.#generation.signal
  }

  stop() {
    this.#generation.abort()
    this.#publish()
  }

  resume() {
    if (!this.signal.aborted) return
    this.#text = ''
    this.#generation = new AbortController()
    this.#publish()
  }

  interrupt() {
    if (this.signal.aborted) return
    const previous = this.#generation
    this.#generation = new AbortController()
    previous.abort()
  }

  observe(listener: Observer, signal: AbortSignal) {
    signal.throwIfAborted()
    this.#listeners.add(listener)
    signal.addEventListener('abort', () => this.#listeners.delete(listener), { once: true })
    listener(this.#activity())
  }

  readonly announce = (caller: Caller, title: string) => {
    const terminal = caller.terminal ? this.terminalTitle(caller.terminal) : undefined
    const source = caller.source === Source.Browser ? 'Browser agent' : (terminal ?? 'Guest')
    this.#text = source + ' · ' + title
    this.#publish()
  }

  async track<T>(work: () => Promise<T>): Promise<T> {
    this.#pending++
    try {
      return await work()
    } finally {
      this.#pending--
      this.#publish()
    }
  }

  #activity(): Activity {
    const stopped = this.signal.aborted
    const text = stopped ? 'Automation stopped' : this.#text
    return { stopped, text, pending: this.#pending > 0 }
  }

  #publish() {
    const activity = this.#activity()
    for (const listener of this.#listeners) listener(activity)
  }
}
