import type {
  RemoteTerminal,
  SharedTerminal,
  TerminalCheckpointProvider,
} from '@waffle-os/runtime/workspaces'
import { LocalTerminalOutput } from './terminals/local-terminal-output'
import { TerminalReplay } from './terminals/terminal-replay'
import {
  INITIAL_GRID,
  validDimension,
  type ByteOutput,
  type LocalDisplay,
  type MirrorDisplay,
  type TerminalDisplay,
  type TerminalGeometry,
} from './terminal-display'
import {
  ShellPrompt,
  ShellReadiness,
  ShellStartup,
  type ShellSignal,
  type StartupOptions,
} from './shell-startup'

export type { TerminalGeometry } from './terminal-display'

// PTY opens and init use WASI errno values, which differ from the runtime's VFS numbers.
export const WasiErrno = { EAGAIN: 6, EIO: 29, ENOMEM: 48, ENOSPC: 51 } as const

export const INPUT_CAPACITY = 1024 * 1024
/** Ctrl+C, the interrupt key. */
export const INTERRUPT = 0x03
export const INPUT_QUEUE_FULL = 'Input queue full. Paste a smaller block.'

type Output = ByteOutput | LocalDisplay | TerminalDisplay
type Local = SharedTerminal['local']
type Endpoint = Local | RemoteTerminal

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
  private waiting?: PromiseWithResolvers<void>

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
      const waiting = Promise.withResolvers<void>()
      this.waiting = waiting
      void this.tty.writable().then(waiting.resolve, waiting.reject)
      await waiting.promise
    } catch (error) {
      if (!this.closed && !this.signal.aborted) throw error
    } finally {
      this.waiting = undefined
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
    this.waiting?.resolve()
    if (this.held) this.discard(this.held)
    return this.writes
  }
}

interface AttachedTerminal {
  readonly tty: Endpoint
  readonly abort: AbortController
  input: BoundedInput
  readonly local?: LocalTerminalOutput
  readonly startup: ShellStartup | TerminalReplay
  reader: Promise<void>
  draining?: Promise<void>
  closing?: Promise<void>
}

/**
 * The one reader and bounded writer for an attached terminal. A local shell holds early typing
 * until its prompt or the input deadline. A mirror declines typing until the display takes the replay.
 */
export class TerminalIo implements ShellSignal {
  private grid: TerminalGeometry
  private active?: AttachedTerminal
  private sink?: Output
  private pending?: LocalTerminalOutput
  onEnd?: () => void
  onError?: (error: unknown) => void

  constructor(
    initial: TerminalGeometry = INITIAL_GRID,
    private readonly startupOptions: StartupOptions = {},
  ) {
    this.grid = {
      cols: validDimension(initial.cols) ? initial.cols : INITIAL_GRID.cols,
      rows: validDimension(initial.rows) ? initial.rows : INITIAL_GRID.rows,
    }
  }

  get output(): Output | undefined {
    return this.sink
  }

  set output(value: Output | undefined) {
    this.sink = value
    // Once closing starts, only the next attachment can use a new display.
    const active = this.active
    if (active && !active.closing) active.local?.replace(value)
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
    if (
      !active ||
      (active.startup instanceof TerminalReplay && this.readiness !== ShellReadiness.Ready)
    )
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

  /** Give shareTerminal a provider for the next local attachment only. */
  checkpoint(format: string): TerminalCheckpointProvider {
    if (this.active) throw new Error('TerminalIo is already attached.')
    const local = new LocalTerminalOutput()
    this.pending = local
    return { format, capture: (options) => local.capture(options) }
  }

  attach(tty: Local): void {
    if (this.active) throw new Error('TerminalIo is already attached.')
    const local = this.pending ?? new LocalTerminalOutput()
    this.pending = undefined
    const abort = new AbortController()
    const input = new BoundedInput(tty, abort.signal, (bytes) => tty.reply(bytes))
    const release = (prompt?: ShellPrompt) => input.release(prompt === ShellPrompt.LineEditor)
    const startup = new ShellStartup(this.startupOptions, release)
    this.connect({ tty, abort, input, startup, local }, () =>
      local.read(tty, this.output, this.grid, startup, (error) =>
        this.readerEnded(abort, { error }),
      ),
    )
  }

  attachMirror(
    tty: RemoteTerminal,
    display: MirrorDisplay,
    format: string,
    changed: () => void,
  ): ShellSignal {
    if (this.active) throw new Error('TerminalIo is already attached.')
    this.pending = undefined
    const abort = new AbortController()
    const input = new BoundedInput(tty, abort.signal)
    const retire = () => {
      const active = this.active
      if (!active || active.abort !== abort || abort.signal.aborted) return
      void active.input.stop()
      active.input = new BoundedInput(tty, abort.signal)
    }
    const startup = new TerminalReplay(display, format, retire, changed)
    this.connect({ tty, abort, input, startup }, async () => {
      tty.resize(this.grid.cols, this.grid.rows)
      await startup.read(tty, (error) => this.readerEnded(abort, { error, streamClosed: true }))
    })
    return startup
  }

  private connect(binding: Omit<AttachedTerminal, 'reader'>, read: () => Promise<void>): void {
    const active = { ...binding, reader: Promise.resolve() }
    this.active = active
    active.reader = read().then(
      () => this.readerEnded(active.abort),
      (error) => this.readerEnded(active.abort, { error }),
    )
  }

  private readerEnded(
    abort: AbortController,
    failure?: { error: unknown; streamClosed?: boolean },
  ): void {
    const active = this.active
    if (abort.signal.aborted || active?.abort !== abort) return
    // The remote already finished a removed grant. Fence the second notification
    // from the pending read and any reentrant close from the presentation.
    if (active.draining && (!failure || failure.streamClosed)) abort.abort()
    this.stopInput()
    if (failure && !abort.signal.aborted) void this.closeImmediate()
    try {
      if (failure) this.onError?.(failure.error)
      else this.onEnd?.()
    } catch {
      // A reporter must never turn retirement into an unhandled rejection.
    }
  }

  /** Take no more input for a terminal whose close has to wait for its program to start. */
  stopInput(): void {
    const active = this.active
    if (!active) return
    active.local?.disableCapture()
    void active.input.stop()
    active.startup.end()
  }

  /** A grant left the list. Stop typing now, but let the stream say how output ends. */
  drainMirror(): Promise<void> {
    const active = this.active
    if (!active || !(active.startup instanceof TerminalReplay)) return Promise.resolve()
    if (active.draining) return active.draining
    if (active.closing) return active.closing
    const input = active.input.stop()
    // Publish the drain before notifying the stage. A disconnect can still close
    // the remote and abort the parser while its final write is pending.
    active.draining = Promise.resolve().then(async () => {
      await active.reader
      await input
      if (active.closing) return active.closing
      if (this.active === active) this.active = undefined
    })
    active.startup.drain()
    return active.draining
  }

  closeAndDrain(): Promise<void> {
    return this.closeWith({ drain: true })
  }

  closeImmediate(): Promise<void> {
    return this.closeWith({ drain: false })
  }

  private closeWith({ drain }: { drain: boolean }): Promise<void> {
    const active = this.active
    if (!active) return Promise.resolve()
    if (active.closing) return active.closing
    if (active.draining && active.abort.signal.aborted) return active.draining
    if (!drain) active.local?.replace(undefined)
    active.closing = Promise.resolve()
      .then(async () => {
        const closed = drain ? active.tty.closeAndDrain() : active.tty.close()
        await Promise.resolve(closed).catch(() => {})
        await active.input.stop().catch(() => {})
        await active.reader.catch(() => {})
      })
      .finally(() => {
        if (this.active === active) this.active = undefined
      })
    active.abort.abort()
    this.stopInput()
    return active.closing
  }
}
