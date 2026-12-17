import { INPUT_CAPACITY } from '../session/terminal-io'

/** Ctrl+C, the interrupt key. */
const INTERRUPT = 0x03
const FULL_MESSAGE = 'Input queue full. Paste a smaller block.'

/** Writes typed bytes to one terminal, in the order it is called. */
export type InputSink = (bytes: Uint8Array) => Promise<void>

/**
 * What is typed for one terminal before it has a port. That terminal takes all of it, ahead of
 * anything typed later, and no other terminal ever does: if it never opens, this goes nowhere.
 * The rules are the ones its port then holds typing with until the shell prompts: an interrupt
 * takes back what was typed before it, and all of it fits in the port's capacity.
 */
export class EarlyInput {
  readonly #chunks: Uint8Array[] = []
  #size = 0
  #ended = false

  write(bytes: Uint8Array): Promise<void> {
    if (this.#ended || !bytes.length) return Promise.resolve()
    const interrupt = bytes.lastIndexOf(INTERRUPT)
    if (interrupt >= 0) this.#take()
    const kept = bytes.slice(Math.max(interrupt, 0))
    if (this.#size + kept.length > INPUT_CAPACITY) return Promise.reject(new Error(FULL_MESSAGE))
    this.#size += kept.length
    this.#chunks.push(kept)
    return Promise.resolve()
  }

  /** The terminal's port is open: it takes everything written so far, in order. */
  async deliver(sink: InputSink): Promise<void> {
    await Promise.all(this.#end().map((bytes) => sink(bytes)))
  }

  /** The terminal is not coming. */
  discard(): void {
    this.#end()
  }

  #end(): readonly Uint8Array[] {
    this.#ended = true
    return this.#take()
  }

  #take(): Uint8Array[] {
    this.#size = 0
    return this.#chunks.splice(0)
  }
}
