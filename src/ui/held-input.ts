import { INPUT_CAPACITY } from '../session/terminal-io'

/** Writes typed bytes to one terminal, in the order it is called. */
export type InputSink = (bytes: Uint8Array) => Promise<void>

const FULL_MESSAGE = 'Input queue full. Paste a smaller block.'

/**
 * Typing for a shell that has no terminal yet. While one is on its way the bytes wait here; its
 * terminal then takes them all, ahead of anything typed later. Waiting for the prompt is that
 * terminal's job (`TerminalIo`): this only covers the time before there is one.
 */
export class HeldInput {
  readonly #chunks: Uint8Array[] = []
  #size = 0
  #holding = false

  /** A shell is on its way, so typing waits for it. */
  get holding(): boolean {
    return this.#holding
  }

  /** Starts holding; a hold under way keeps what it has. */
  hold(): void {
    this.#holding = true
  }

  push(bytes: Uint8Array): Promise<void> {
    if (!this.#holding) return Promise.resolve()
    if (this.#size + bytes.length > INPUT_CAPACITY) {
      return Promise.reject(new Error(FULL_MESSAGE))
    }
    this.#size += bytes.length
    this.#chunks.push(bytes)
    return Promise.resolve()
  }

  /** The shell's terminal exists: it takes everything held, in order, before this returns. */
  async deliver(sink: InputSink): Promise<void> {
    await Promise.all(this.#take().map((bytes) => sink(bytes)))
  }

  /** No shell is coming: what was typed for it goes too. */
  drop(): void {
    this.#take()
  }

  #take(): readonly Uint8Array[] {
    this.#holding = false
    this.#size = 0
    return this.#chunks.splice(0)
  }
}
