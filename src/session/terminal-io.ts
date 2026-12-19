import type { BootedTerminal } from '@waffle-os/runtime'
import {
  ShellReadiness,
  ShellStartup,
  StartupEnd,
  type ShellSignal,
  type StartupOptions,
} from './shell-startup'

// PTY opens and init use WASI errno values, which differ from the runtime's VFS numbers.
export const WasiErrno = { EAGAIN: 6, ENOMEM: 48, ENOSPC: 51 } as const

const MAX_DIMENSION = 0xffff
const DEFAULT_COLS = 80
const DEFAULT_ROWS = 24
export const INPUT_CAPACITY = 1024 * 1024
/** Ctrl+C, the interrupt key. */
export const INTERRUPT = 0x03
export const INPUT_QUEUE_FULL = 'Input queue full. Paste a smaller block.'

export interface TerminalGeometry {
  readonly cols: number
  readonly rows: number
}

export type OutputSink = (bytes: Uint8Array) => void | Promise<void>

const validDimension = (value: number) =>
  Number.isInteger(value) && value > 0 && value <= MAX_DIMENSION

async function readOutput(
  tty: BootedTerminal,
  getSink: () => OutputSink | undefined,
  shown: (bytes: Uint8Array) => void,
) {
  const reader = tty.output.getReader()
  for (;;) {
    const chunk = await reader.read()
    if (chunk.done) return
    const sink = getSink()
    if (sink) await sink(chunk.value)
    shown(chunk.value)
  }
}

interface HeldChunk {
  readonly bytes: Uint8Array
  readonly sent: PromiseWithResolvers<void>
}

/** The bytes taken and not yet written, up to `INPUT_CAPACITY`. */
class Room {
  private used = 0

  constructor(private readonly refusal: string) {}

  take(count: number): void {
    if (this.used + count > INPUT_CAPACITY) throw new Error(this.refusal)
    this.used += count
  }

  free(count: number): void {
    this.used -= count
  }
}

/**
 * Writes input in order, holding what comes before `release` within the same capacity. Replies
 * have as much room of their own, so typing never keeps the display from answering.
 */
class BoundedInput {
  private held?: HeldChunk[] = []
  private readonly typed = new Room(INPUT_QUEUE_FULL)
  private readonly replies = new Room('Reply queue full.')
  private writes = Promise.resolve()
  private closed = false

  constructor(
    readonly tty: BootedTerminal,
    readonly signal: AbortSignal,
  ) {}

  async send(bytes: Uint8Array): Promise<void> {
    if (this.closed || this.signal.aborted || !bytes.length) return
    return this.held ? this.hold(this.held, bytes) : this.write(bytes, this.typed)
  }

  /** Write an answer the program waits for: ahead of held input, else in its turn. */
  async reply(bytes: Uint8Array): Promise<void> {
    if (this.closed || this.signal.aborted || !bytes.length) return
    return this.write(bytes, this.replies)
  }

  /**
   * Write what was held, then everything sent after it as it comes. With `interruptSpent`, an
   * interrupt that leads the held input has done its work and is left out.
   */
  release(interruptSpent: boolean): void {
    const held = this.held ?? []
    this.held = undefined
    for (const { bytes, sent } of held) {
      this.typed.free(bytes.length)
      const spent = interruptSpent && bytes[0] === INTERRUPT
      sent.resolve(this.write(spent ? bytes.subarray(1) : bytes, this.typed))
    }
  }

  /**
   * An interrupt discards the input before it, as the terminal's line discipline does, so a
   * command the user took back never runs. The interrupt itself waits, because SIGINT kills a
   * shell that has not set up its signals yet. A shell that then reaches its prompt has nothing
   * left to interrupt; a program that did not gets it when the wait runs out.
   */
  private hold(held: HeldChunk[], bytes: Uint8Array): Promise<void> {
    const interrupt = bytes.lastIndexOf(INTERRUPT)
    if (interrupt >= 0) this.discard(held)
    const kept = bytes.slice(Math.max(interrupt, 0))
    this.typed.take(kept.length)
    const sent = Promise.withResolvers<void>()
    held.push({ bytes: kept, sent })
    return sent.promise
  }

  private discard(held: HeldChunk[]): void {
    for (const { bytes, sent } of held.splice(0)) {
      this.typed.free(bytes.length)
      sent.resolve()
    }
  }

  private write(bytes: Uint8Array, room: Room): Promise<void> {
    room.take(bytes.length)
    const sent = this.writes
      .then(() => this.writeChunk(bytes))
      .finally(() => room.free(bytes.length))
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
    if (this.held) this.discard(this.held)
    return this.writes
  }
}

interface AttachedTerminal {
  readonly tty: BootedTerminal
  readonly abort: AbortController
  readonly input: BoundedInput
  readonly startup: ShellStartup
  readonly reader: Promise<void>
  closing?: Promise<void>
}

/**
 * Owns one `BootedTerminal` PTY bridge: bounded 1 MiB paste queue, partial-write retries,
 * backpressure via `writable()`, resize propagation, and finite `closeAndDrain()`. It holds input
 * until the program in the terminal is ready for it, and says when that is.
 */
export class TerminalIo implements ShellSignal {
  private grid: TerminalGeometry
  private active?: AttachedTerminal
  output?: OutputSink
  onError?: (error: unknown) => void

  constructor(
    initial: TerminalGeometry = { cols: DEFAULT_COLS, rows: DEFAULT_ROWS },
    private readonly startupOptions: StartupOptions = {},
  ) {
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

  /** Of the terminal attached now; a later boot's console attaches a new one. */
  get readiness(): ShellReadiness {
    return this.active?.startup.readiness ?? ShellReadiness.Ended
  }

  /** Read it once the terminal is attached: each attachment settles its own. */
  get ready(): Promise<ShellReadiness> {
    return this.active?.startup.ready ?? Promise.resolve(ShellReadiness.Ended)
  }

  resize(cols: number, rows: number): void {
    if (!validDimension(cols) || !validDimension(rows)) return
    this.grid = { cols, rows }
    this.active?.tty.resize(cols, rows)
  }

  /** Typing: held until the shell is ready. */
  send(bytes: Uint8Array): Promise<void> {
    return this.active?.input.send(bytes) ?? Promise.resolve()
  }

  /** The display's answer to a query from the program, which may wait for it before it is ready. */
  reply(bytes: Uint8Array): Promise<void> {
    return this.active?.input.reply(bytes) ?? Promise.resolve()
  }

  /** The storage `startupOptions.parked` reads was parked or came back. */
  parkedChanged(): void {
    this.active?.startup.parkedChanged()
  }

  attach(tty: BootedTerminal): void {
    if (this.active) {
      throw new Error('TerminalIo is already attached.')
    }
    tty.resize(this.grid.cols, this.grid.rows)
    const abort = new AbortController()
    const input = new BoundedInput(tty, abort.signal)
    const startup = new ShellStartup(this.startupOptions, (end) => {
      if (end === StartupEnd.Gone) void input.stop()
      else input.release(end === StartupEnd.LineEditor)
    })
    let readerFailed = false
    let readerError: unknown
    const reader = readOutput(
      tty,
      () => this.output,
      (bytes) => startup.observe(bytes),
    ).catch((error) => {
      readerFailed = true
      readerError = error
    })
    this.active = { tty, abort, input, startup, reader }
    void reader.then(() => {
      startup.end()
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

  /** Take no more input for a terminal whose close has to wait for its program to start. */
  stopInput(): void {
    this.active?.startup.end()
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
    active.startup.end()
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
