import type { KeymapSpec } from './ports'

/** The keymap that keyboards get. Its file closes once another one took over and no send needs it. */
export class ServedKeymap {
  readonly spec: KeymapSpec
  readonly #close: (fdHandle: number) => void
  #sends = 0
  #isReplaced = false

  constructor(spec: KeymapSpec, close: (fdHandle: number) => void) {
    this.spec = spec
    this.#close = close
  }

  /** The caller runs what this returns once the file has reached the client, or never will. */
  beginSend(): () => void {
    this.#sends++
    return () => {
      this.#sends--
      this.#closeUnused()
    }
  }

  /** New keyboards get another one from here on. */
  replace(): void {
    this.#isReplaced = true
    this.#closeUnused()
  }

  #closeUnused(): void {
    if (this.#isReplaced && this.#sends === 0) this.#close(this.spec.fdHandle)
  }
}
