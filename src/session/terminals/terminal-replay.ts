import type { RemoteTerminal, TerminalFrame, TerminalPosition } from '@waffle-os/runtime/workspaces'
import { notifySafely } from '../announcer'
import { ShellReadiness, type ShellSignal } from '../shell-startup'
import { validDimension, type MirrorDisplay } from '../terminal-display'

function validPosition({ at, generation, cols, rows, bytes }: TerminalFrame): boolean {
  return (
    Number.isSafeInteger(at) &&
    at >= 0 &&
    Number.isSafeInteger(at + bytes.byteLength) &&
    Number.isSafeInteger(generation) &&
    generation >= 0 &&
    validDimension(cols) &&
    validDimension(rows)
  )
}

function continues(position: TerminalPosition | undefined, frame: TerminalFrame): boolean {
  if (!position || position.at !== frame.at) return false
  if (position.generation + 1 === frame.generation) return true
  return (
    position.generation === frame.generation &&
    position.cols === frame.cols &&
    position.rows === frame.rows
  )
}

/** Holds no state bytes between frames, only the next expected position. */
export class TerminalReplay implements ShellSignal {
  private readonly first = Promise.withResolvers<ShellReadiness>()
  readonly ready = this.first.promise
  readiness: ShellReadiness = ShellReadiness.Starting
  private parser?: AbortController
  private next?: TerminalPosition
  private cancelled = false

  constructor(
    private readonly display: MirrorDisplay,
    private readonly format: string,
    private readonly retireInput: () => void,
    private readonly changed: () => void,
  ) {}

  private start(frame: TerminalFrame): void {
    const previous = this.parser
    if (this.readiness !== ShellReadiness.Ended) {
      this.readiness = ShellReadiness.Starting
      if (previous) this.retireInput()
    }
    this.parser = new AbortController()
    previous?.abort()
    if (this.parser.signal.aborted) return
    if (frame.state && (!frame.state.byteLength || frame.format !== this.format))
      throw new Error('Invalid terminal checkpoint or format.')
    if (this.readiness !== ShellReadiness.Ended) this.changed()
  }

  private async apply(frame: TerminalFrame): Promise<void> {
    if (!validPosition(frame)) throw new Error('Invalid mirror position.')
    if (frame.isCut || frame.state) this.start(frame)
    else if (!continues(this.next, frame)) throw new Error('Discontinuous terminal output.')

    const signal = this.parser?.signal
    if (!signal || signal.aborted) return
    const { at, generation, cols, rows, bytes } = frame
    const end = at + bytes.byteLength
    await this.display.frame(frame, signal)
    // A revoke queued with the acknowledgement must win before admitting input.
    if (frame.isCurrent && this.readiness === ShellReadiness.Starting) await Promise.resolve()
    if (signal.aborted) return
    this.next = { at: end, generation, cols, rows }
    if (!frame.isCurrent || this.readiness !== ShellReadiness.Starting) return
    this.readiness = ShellReadiness.Ready
    // Reconcile the stage before waking clients of the first ready promise. The
    // notification may itself withdraw this grant and settle it as Ended.
    this.changed()
    if (!signal.aborted) this.first.resolve(this.readiness)
  }

  async read(tty: RemoteTerminal, failed: (error: unknown) => void): Promise<void> {
    const reader = tty.output.getReader()
    // A revoke can race an already fulfilled read or a suspended display. Normal
    // closure, however, says nothing about acknowledgement of the final frame.
    void reader.closed.catch(failed)
    while (!this.cancelled) {
      const chunk = await reader.read()
      if (chunk.done) return this.finish()
      // Let a rejection queued alongside the read invalidate it before display.
      await Promise.resolve()
      if (this.cancelled) return
      await this.apply(chunk.value)
    }
  }

  private finish(): void | Promise<void> {
    const signal = this.parser?.signal
    if (!signal || !this.display.finish) return
    this.drain()
    if (!signal.aborted) return this.display.finish(signal)
  }

  /** Stop input while the reader continues to acknowledge the accepted suffix. */
  drain(): void {
    if (this.readiness === ShellReadiness.Ended) return
    this.stopInput()
    notifySafely(this.changed)
  }

  private stopInput(): void {
    this.readiness = ShellReadiness.Ended
    this.first.resolve(this.readiness)
  }

  end(): void {
    this.cancelled = true
    this.stopInput()
    this.parser?.abort()
  }
}
