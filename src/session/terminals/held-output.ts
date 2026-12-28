import type { ByteOutput, LocalDisplay, TerminalGeometry } from '../terminal-display'

/**
 * The intended PTY waits at its first operation, which may be a size change. The reader
 * keeps the order and owns the bytes. Releasing a retired candidate never wakes a parser.
 */
export class HeldOutput implements LocalDisplay {
  private readonly available = Promise.withResolvers<void>()
  private display?: LocalDisplay

  write(bytes: Uint8Array) {
    if (this.display) return this.display.write(bytes)
    return this.available.promise.then(() => this.display?.write(bytes))
  }

  applySize(size: TerminalGeometry) {
    if (this.display) return this.display.applySize(size)
    return this.available.promise.then(() => this.display?.applySize(size))
  }

  serialize(expected: TerminalGeometry) {
    return this.display?.serialize(expected)
  }

  show(display: LocalDisplay): void {
    this.display = display
    this.available.resolve()
  }

  release(): void {
    this.available.resolve()
  }
}

/**
 * While init's choice is unknown the reserved parser follows the console from byte zero.
 * The log keeps printing on its own when the parser goes to the intended PTY.
 */
export class ConsoleOutput implements LocalDisplay {
  private pending?: Promise<void>

  constructor(
    private display: LocalDisplay | undefined,
    private log: (() => ByteOutput | undefined) | undefined,
  ) {}

  write(bytes: Uint8Array) {
    const printed = this.log?.()?.write(bytes)
    if (!this.display) return printed
    const parsed = this.display.write(bytes)
    this.pending = parsed || undefined
    if (!printed) return parsed
    if (!parsed) return printed
    return Promise.all([printed, parsed]).then(() => {})
  }

  applySize(size: TerminalGeometry) {
    if (!this.display) return
    this.pending = this.display.applySize(size) || undefined
    return this.pending
  }

  serialize(expected: TerminalGeometry) {
    if (!this.log) return this.display?.serialize(expected)
  }

  takeConsole(): void {
    this.log = undefined
  }

  /** Queued writes still belong to this boot even if the page installs its next sink. */
  freezeLog(): void {
    if (!this.log) return
    const sink = this.log()
    this.log = () => sink
  }

  /** The window wraps the same parser with its own lifetime and presentation checks. */
  adopt(display: LocalDisplay): void {
    this.display = display
  }

  /** Stop delivering to this parser before awaiting the last admitted mutation. */
  detach(): void {
    this.display = undefined
  }

  drain(): Promise<void> | undefined {
    return this.pending
  }
}
