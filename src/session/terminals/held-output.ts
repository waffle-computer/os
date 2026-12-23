import type { OutputSink } from '../terminal-io'

/** As much as the page keeps of what the system prints. */
const RECENT_BYTES = 64 * 1024

/** The newest part of a terminal's output. */
export class RecentOutput {
  readonly chunks: Uint8Array[] = []
  private size = 0

  add(bytes: Uint8Array): void {
    const { chunks } = this
    const kept = bytes.subarray(-RECENT_BYTES)
    chunks.push(kept)
    this.size += kept.length
    while (this.size - chunks[0]!.length >= RECENT_BYTES) this.size -= chunks.shift()!.length
  }
}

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
