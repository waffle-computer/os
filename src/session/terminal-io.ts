import type { BootedTerminal } from '@waffle-os/runtime'

const MAX_DIMENSION = 0xffff
const DEFAULT_COLS = 80
const DEFAULT_ROWS = 24
export const INPUT_CAPACITY = 1024 * 1024

export interface TerminalGeometry {
  readonly cols: number
  readonly rows: number
}

export type OutputSink = (bytes: Uint8Array) => void | Promise<void>

const validDimension = (value: number) =>
  Number.isInteger(value) && value > 0 && value <= MAX_DIMENSION

async function readOutput(tty: BootedTerminal, getSink: () => OutputSink | undefined) {
  const reader = tty.output.getReader()
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) return
      const sink = getSink()
      if (sink) await sink(chunk.value)
    }
  } finally {
    reader.releaseLock()
  }
}

class BoundedInput {
  private pending = 0
  private writes = Promise.resolve()
  private closed = false

  constructor(
    readonly tty: BootedTerminal,
    readonly signal: AbortSignal,
  ) {}

  send(bytes: Uint8Array): Promise<void> {
    if (this.closed || this.signal.aborted || !bytes.length) return Promise.resolve()
    if (this.pending + bytes.length > INPUT_CAPACITY) {
      return Promise.reject(new Error('Input queue full. Paste a smaller block.'))
    }
    this.pending += bytes.length
    const sent = this.writes
      .then(() => this.writeChunk(bytes))
      .finally(() => {
        this.pending -= bytes.length
      })
    this.writes = sent.catch(() => {})
    return sent
  }

  private async waitWritable(): Promise<void> {
    try {
      await this.tty.writable()
    } catch (error) {
      if (!this.closed && !this.signal.aborted) throw error
    }
  }

  private async writeChunk(bytes: Uint8Array): Promise<void> {
    let offset = 0
    while (!this.closed && !this.signal.aborted && offset < bytes.length) {
      const count = this.tty.write(bytes.subarray(offset))
      if (count) offset += count
      else await this.waitWritable()
    }
  }

  stop(): Promise<void> {
    this.closed = true
    return this.writes
  }
}

interface AttachedTerminal {
  readonly tty: BootedTerminal
  readonly abort: AbortController
  readonly input: BoundedInput
  readonly reader: Promise<void>
  closing?: Promise<void>
}

/**
 * Owns one `BootedTerminal` PTY bridge: bounded 1 MiB paste queue, partial-write retries,
 * backpressure via `writable()`, resize propagation, and finite `closeAndDrain()`.
 */
export class TerminalIo {
  private grid: TerminalGeometry
  private active?: AttachedTerminal
  output?: OutputSink
  onError?: (error: unknown) => void

  constructor(initial: TerminalGeometry = { cols: DEFAULT_COLS, rows: DEFAULT_ROWS }) {
    this.grid = {
      cols: validDimension(initial.cols) ? initial.cols : DEFAULT_COLS,
      rows: validDimension(initial.rows) ? initial.rows : DEFAULT_ROWS,
    }
  }

  get geometry(): TerminalGeometry {
    return { ...this.grid }
  }

  get attached(): boolean {
    return this.active !== undefined && !this.active.abort.signal.aborted
  }

  resize(cols: number, rows: number): void {
    if (!validDimension(cols) || !validDimension(rows)) return
    this.grid = { cols, rows }
    this.active?.tty.resize(cols, rows)
  }

  send(bytes: Uint8Array): Promise<void> {
    return this.active?.input.send(bytes) ?? Promise.resolve()
  }

  attach(tty: BootedTerminal): void {
    if (this.active) {
      throw new Error('TerminalIo is already attached.')
    }
    tty.resize(this.grid.cols, this.grid.rows)
    const abort = new AbortController()
    const input = new BoundedInput(tty, abort.signal)
    let readerFailed = false
    let readerError: unknown
    const reader = readOutput(tty, () => this.output).catch((error) => {
      readerFailed = true
      readerError = error
    })
    this.active = { tty, abort, input, reader }
    void reader.then(() => {
      if (!readerFailed || abort.signal.aborted) return
      abort.abort()
      void this.closeImmediate()
      try {
        this.onError?.(readerError)
      } catch {
        // Isolate callback failures so terminal cleanup never produces an unhandled rejection.
      }
    })
  }

  closeAndDrain(): Promise<void> {
    return this.closeWith((tty) => tty.closeAndDrain())
  }

  closeImmediate(): Promise<void> {
    return this.closeWith((tty) => tty.close())
  }

  private closeWith(closeTty: (tty: BootedTerminal) => Promise<void> | void): Promise<void> {
    const active = this.active
    if (!active) return Promise.resolve()
    if (active.closing) return active.closing
    active.abort.abort()
    active.closing = Promise.resolve()
      .then(async () => {
        await Promise.resolve(closeTty(active.tty)).catch(() => {})
        await active.input.stop().catch(() => {})
        await active.reader.catch(() => {})
      })
      .finally(() => {
        if (this.active === active) this.active = undefined
      })
    return active.closing
  }
}
