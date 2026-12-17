import { ShellReadiness } from '../session/shell-startup'

/**
 * Whether the user has a shell to type into, from what each shell of one boot says about itself.
 * It is `Starting` while any is on its way, `Ready` from the first that gets there until the boot
 * ends, and `Ended` when every one went first.
 */
export class FirstShell {
  readonly #onChange: (readiness: ShellReadiness) => void
  #readiness: ShellReadiness = ShellReadiness.Starting
  #onTheirWay = 0

  constructor(onChange: (readiness: ShellReadiness) => void) {
    this.#onChange = onChange
  }

  /** A shell is on its way; `ready` settles as `TerminalIo.ready` does. */
  async follow(ready: Promise<ShellReadiness>): Promise<void> {
    this.#onTheirWay++
    this.#change(ShellReadiness.Starting)
    const readiness = await ready
    this.#onTheirWay--
    if (readiness === ShellReadiness.Ready || this.#onTheirWay === 0) this.#change(readiness)
  }

  #change(readiness: ShellReadiness): void {
    if (this.#readiness === ShellReadiness.Ready || this.#readiness === readiness) return
    this.#readiness = readiness
    this.#onChange(readiness)
  }
}
