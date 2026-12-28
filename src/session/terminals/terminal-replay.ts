import type { RemoteTerminal, TerminalFrame, TerminalPosition } from '@waffle-os/runtime/workspaces'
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

  constructor(
    private readonly display: MirrorDisplay,
    private readonly format: string,
    private readonly retireInput: () => void,
    private readonly changed: () => void,
  ) {}

  private start(frame: TerminalFrame): void {
    this.readiness = ShellReadiness.Starting
    const previous = this.parser
    if (previous) this.retireInput()
    this.parser = new AbortController()
    previous?.abort()
    if (this.parser.signal.aborted) return
    if (frame.state && (!frame.state.byteLength || frame.format !== this.format))
      throw new Error('Invalid terminal checkpoint or format.')
    this.changed()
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
    if (signal.aborted) return
    this.next = { at: end, generation, cols, rows }
    if (!frame.isCurrent || this.readiness === ShellReadiness.Ready) return
    this.readiness = ShellReadiness.Ready
    // Reconcile the stage before waking clients of the first ready promise. The
    // notification may itself withdraw this grant and settle it as Ended.
    this.changed()
    if (!signal.aborted) this.first.resolve(this.readiness)
  }

  async read(tty: RemoteTerminal): Promise<void> {
    const reader = tty.output.getReader()
    while (!this.ended()) {
      const chunk = await reader.read()
      if (chunk.done || this.ended()) return
      await this.apply(chunk.value)
    }
  }

  private ended(): boolean {
    return this.readiness === ShellReadiness.Ended
  }

  end(): void {
    this.readiness = ShellReadiness.Ended
    this.first.resolve(this.readiness)
    this.parser?.abort()
  }
}
