import { INPUT_CAPACITY, INPUT_QUEUE_FULL, INTERRUPT } from '../session/terminal-io'

/** Where a terminal's input goes: its port, or what holds it until there is one. */
export type InputSink = (bytes: Uint8Array) => Promise<void>

/**
 * Typing in order, under the rules a terminal's port has for what it holds: an interrupt takes
 * back what came before it, and then what does not fit is refused whole.
 */
export class TypingQueue<T> {
  readonly #items: T[] = []
  #size = 0

  /** Returns false when `item` did not fit. */
  add(item: T, size: number, interrupts: boolean): boolean {
    if (interrupts) this.take()
    if (this.#size + size > INPUT_CAPACITY) return false
    this.#size += size
    this.#items.push(item)
    return true
  }

  take(): readonly T[] {
    this.#size = 0
    return this.#items.splice(0)
  }
}

/**
 * What is typed for one terminal before it has a port. It goes to that terminal or nowhere: once
 * delivered or discarded, it takes nothing more.
 */
export class EarlyInput {
  readonly #queue = new TypingQueue<Uint8Array>()
  #refused = false
  #ended = false

  write(bytes: Uint8Array): Promise<void> {
    if (this.#ended || !bytes.length) return Promise.resolve()
    const interrupt = bytes.lastIndexOf(INTERRUPT)
    const kept = bytes.slice(Math.max(interrupt, 0))
    if (this.#queue.add(kept, kept.length, interrupt >= 0)) return Promise.resolve()
    return Promise.reject(new Error(INPUT_QUEUE_FULL))
  }

  /** Typing for this terminal was refused where nothing could say so; `deliver` does. */
  refused(): void {
    this.#refused = true
  }

  /** Gives `sink` what was typed, in order. */
  async deliver(sink: InputSink): Promise<void> {
    if (this.#ended) return
    const sent = this.#end().map((bytes) => sink(bytes))
    // First, so it is said before the shell draws its prompt.
    if (this.#refused) sent.unshift(Promise.reject(new Error(INPUT_QUEUE_FULL)))
    await Promise.all(sent)
  }

  discard(): void {
    this.#end()
  }

  #end(): readonly Uint8Array[] {
    this.#ended = true
    return this.#queue.take()
  }
}
