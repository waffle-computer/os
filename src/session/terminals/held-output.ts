import type { OutputSink } from '../terminal-io'

/**
 * Keeps a terminal's output until a window shows it. The terminal waits meanwhile, so nothing is
 * lost and nothing piles up. `before` is what a window has to show first.
 */
export class HeldOutput {
  private readonly shown = Promise.withResolvers<void>()
  private sink?: OutputSink

  constructor(private readonly before: Uint8Array[] = []) {}

  readonly write: OutputSink = async (bytes) => {
    await this.shown.promise
    await this.sink?.(bytes)
  }

  /** A window takes the output from here on. */
  show(sink: OutputSink): void {
    this.sink = sink
    this.shown.resolve(this.replay(sink))
  }

  /** Nobody will show it: what comes is dropped, so that the terminal can end. */
  release(): void {
    this.shown.resolve()
  }

  private async replay(sink: OutputSink): Promise<void> {
    for (const bytes of this.before.splice(0)) await sink(bytes)
  }
}
