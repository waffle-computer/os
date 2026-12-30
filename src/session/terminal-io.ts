import type { RemoteTerminal, SharedTerminal, TerminalFrame } from '@waffle-os/runtime/workspaces'
import {
  ShellReadiness,
  ShellStartup,
  StartupEnd,
  type ShellSignal,
  type StartupOptions,
} from './shell-startup'

// PTY opens and init use WASI errno values, which differ from the runtime's VFS numbers.
export const WasiErrno = { EAGAIN: 6, EIO: 29, ENOMEM: 48, ENOSPC: 51 } as const

const MAX_DIMENSION = 0xffff
const DEFAULT_COLS = 80
const DEFAULT_ROWS = 24
export const INPUT_CAPACITY = 1024 * 1024
/** RIS, the full reset of a terminal's screen, history and modes. */
const FULL_RESET = Uint8Array.of(0x1b, 0x63)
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

type Local = SharedTerminal['local']
type Endpoint = Local | RemoteTerminal

/** A running shell needs no prompt detection. Its reset and recent output set the encoder modes. */
class Replay implements ShellSignal {
  private readonly first = Promise.withResolvers<ShellReadiness>()
  readonly ready = this.first.promise
  readiness: ShellReadiness = ShellReadiness.Starting

  observe(): void {
    if (this.readiness !== ShellReadiness.Starting) return
    this.readiness = ShellReadiness.Ready
    this.first.resolve(this.readiness)
  }

  end(): void {
    this.readiness = ShellReadiness.Ended
    this.first.resolve(this.readiness)
  }
}

async function readOutput<Chunk>(
  output: ReadableStream<Chunk>,
  show: (chunk: Chunk) => Promise<void>,
) {
  const reader = output.getReader()
  for (;;) {
    const chunk = await reader.read()
    if (chunk.done) return
    await show(chunk.value)
  }
}

/** What a display writes for a frame. Whatever it showed before a cut is no longer true. */
function frameBytes({ isCut, bytes }: TerminalFrame): Uint8Array {
  return isCut ? joined([FULL_RESET, bytes]) : bytes
}

function joined(parts: readonly Uint8Array[]): Uint8Array {
  const all = new Uint8Array(parts.reduce((size, part) => size + part.length, 0))
  let at = 0
  for (const part of parts) {
    all.set(part, at)
    at += part.length
  }
  return all
}

interface HeldChunk {
  readonly bytes: Uint8Array
  readonly sent: PromiseWithResolvers<void>
}

/** The bytes taken and not yet written, up to `INPUT_CAPACITY`. */
class Room {
  private used = 0

  constructor(
    private readonly refusal: string,
    readonly write: Endpoint['write'],
  ) {}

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
  private held?: HeldChunk[]
  private readonly typed: Room
  private readonly replies?: Room
  private writes = Promise.resolve()
  private closed = false

  constructor(
    readonly tty: Endpoint,
    readonly signal: AbortSignal,
    answer?: Local['reply'],
  ) {
    this.typed = new Room(INPUT_QUEUE_FULL, (bytes) => tty.write(bytes))
    if (!answer) return
    this.held = []
    this.replies = new Room('Reply queue full.', answer)
  }

  async send(bytes: Uint8Array): Promise<void> {
    if (this.closed || this.signal.aborted || !bytes.length) return
    return this.held ? this.hold(this.held, bytes) : this.write(bytes, this.typed)
  }

  /** Write an answer the program waits for: ahead of held input, else in its turn. */
  async reply(bytes: Uint8Array): Promise<void> {
    if (this.closed || this.signal.aborted || !bytes.length) return
    if (this.replies) return this.write(bytes, this.replies)
  }

  /**
   * Write what was held, then everything sent after it as it comes. It goes in one piece: what
   * arrives after the first command has begun is echoed twice. With `interruptSpent`, an interrupt
   * that leads the held input has done its work and is left out.
   */
  release(interruptSpent: boolean): void {
    const held = this.held ?? []
    this.held = undefined
    if (!held.length) return
    const bytes = joined(held.map((chunk) => chunk.bytes))
    this.typed.free(bytes.length)
    const spent = interruptSpent && bytes[0] === INTERRUPT
    const written = this.write(spent ? bytes.subarray(1) : bytes, this.typed)
    for (const { sent } of held) sent.resolve(written)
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
      .then(() => this.writeChunk(bytes, room))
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

  private async writeChunk(bytes: Uint8Array, room: Room): Promise<void> {
    let offset = 0
    while (!this.closed && !this.signal.aborted && offset < bytes.length) {
      const count = room.write(bytes.subarray(offset))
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
  readonly tty: Endpoint
  readonly abort: AbortController
  readonly input: BoundedInput
  readonly startup: ShellStartup | Replay
  readonly reader: Promise<void>
  closing?: Promise<void>
}

/**
 * The one reader and bounded writer for an attached terminal. A local shell holds early
 * typing until its prompt. A mirror declines typing until the display has taken the replay.
 */
export class TerminalIo implements ShellSignal {
  private grid: TerminalGeometry
  private active?: AttachedTerminal
  output?: OutputSink
  onEnd?: () => void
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
    return this.active !== undefined && this.readiness !== ShellReadiness.Ended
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
    if (this.attached) this.active?.tty.resize(cols, rows)
  }

  /** Only local shells can take early typing. */
  send(bytes: Uint8Array): Promise<void> {
    const active = this.active
    if (!active || (active.startup instanceof Replay && this.readiness !== ShellReadiness.Ready))
      return Promise.resolve()
    return active.input.send(bytes)
  }

  /** The display's answer to a query from the program, which may wait for it before it is ready. */
  reply(bytes: Uint8Array): Promise<void> {
    return this.active?.input.reply(bytes) ?? Promise.resolve()
  }

  /** The storage `startupOptions.parked` reads was parked or came back. */
  parkedChanged(): void {
    const startup = this.active?.startup
    if (startup instanceof ShellStartup) startup.parkedChanged()
  }

  attach(tty: Local): void {
    const answer: Local['reply'] = (bytes) => tty.reply(bytes)
    const abort = new AbortController()
    const input = new BoundedInput(tty, abort.signal, answer)
    const startup = new ShellStartup(this.startupOptions, (end) => {
      if (end === StartupEnd.Gone) void input.stop()
      else input.release(end === StartupEnd.LineEditor)
    })
    this.connect({ tty, abort, input, startup }, () =>
      readOutput(tty.output, async (bytes) => {
        await this.output?.(bytes)
        startup.observe(bytes)
      }),
    )
  }

  attachMirror(tty: RemoteTerminal): ShellSignal {
    if (!this.output) throw new Error('A mirror needs a live output sink.')
    const abort = new AbortController()
    const input = new BoundedInput(tty, abort.signal)
    const startup = new Replay()
    this.connect({ tty, abort, input, startup }, () =>
      readOutput(tty.output, async (frame) => {
        const bytes = frameBytes(frame)
        if (bytes.length && !abort.signal.aborted) await this.output?.(bytes)
        if (frame.isCurrent) startup.observe()
      }),
    )
    return startup
  }

  private connect(terminal: Omit<AttachedTerminal, 'reader'>, read: () => Promise<void>): void {
    if (this.active) throw new Error('TerminalIo is already attached.')
    const { tty, abort } = terminal
    tty.resize(this.grid.cols, this.grid.rows)
    const reader = read().then(
      () => this.readerEnded(abort),
      (error) => this.readerEnded(abort, { error }),
    )
    this.active = { ...terminal, reader }
  }

  private readerEnded(abort: AbortController, failure?: { error: unknown }): void {
    if (abort.signal.aborted) return
    this.stopInput()
    if (failure) void this.closeImmediate()
    try {
      if (failure) this.onError?.(failure.error)
      else this.onEnd?.()
    } catch {
      // A reporter must never turn retirement into an unhandled rejection.
    }
  }

  /** Take no more input for a terminal whose close has to wait for its program to start. */
  stopInput(): void {
    this.active?.startup.end()
    void this.active?.input.stop()
  }

  closeAndDrain(): Promise<void> {
    return this.closeWith((tty) => tty.closeAndDrain())
  }

  closeImmediate(): Promise<void> {
    return this.closeWith((tty) => tty.close())
  }

  private closeWith(closeTty: (tty: Endpoint) => Promise<void> | void): Promise<void> {
    const active = this.active
    if (!active) return Promise.resolve()
    if (active.closing) return active.closing
    active.abort.abort()
    this.stopInput()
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
