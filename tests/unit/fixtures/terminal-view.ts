import {
  Errno,
  VfsErrnoError,
  type JsonValue,
  type RemoteTerminal,
  type RuntimeView,
  type TerminalFrame,
  type TerminalPosition,
} from '@waffle-os/runtime/workspaces'
import { fixture, joining } from '../fixture'

export const geometry = { cols: 91, rows: 31 }
export const encode = (text: string) => new TextEncoder().encode(text)
export const replay = encode('\x1b[?2004h\x1b[?1h\x1b[6n')
export const reply = encode('\x1b[1;1R')

/** Give the session grants and metadata in either order, including synchronous detach notices. */
export class View implements RuntimeView {
  readonly surfaces = []
  state: JsonValue | undefined
  terminals: readonly Remote[] = []
  onTerminalsChange: RuntimeView['onTerminalsChange']
  onStateChange: RuntimeView['onStateChange']
  disconnects = 0

  publish(state: JsonValue): void {
    this.state = state
    this.onStateChange?.(state)
  }

  /** A list notification alone says nothing about the outcome of an outstanding read. */
  grant(...terminals: Remote[]): void {
    this.terminals = terminals
    this.onTerminalsChange?.(terminals)
  }

  /** A change in rights withdraws the old stream even for a replacement with the same ID. */
  regrant(...terminals: Remote[]): void {
    for (const prior of this.terminals) {
      if (!terminals.includes(prior)) prior.end(new VfsErrnoError(Errno.EACCES))
    }
    this.grant(...terminals)
  }

  disconnect(): void {
    this.disconnects++
    for (const terminal of this.terminals) terminal.end()
  }

  terminal(id: string, title = id, readOnly = false) {
    const remote = new Remote(id, title, readOnly, () => {
      if (this.terminals.includes(remote))
        this.grant(...this.terminals.filter((item) => item !== remote))
    })
    return remote
  }
}

const WINDOW_BYTES = 16 * 1024

/** Detect duplicate closes, stalled writes, and attempts to read a grant twice. */
export class Remote implements RemoteTerminal {
  private controller!: ReadableStreamDefaultController<TerminalFrame>
  private next?: TerminalPosition
  readonly output = new ReadableStream<TerminalFrame>(
    {
      start: (controller) => {
        this.controller = controller
      },
    },
    { highWaterMark: 0 },
  )
  readonly writes: Uint8Array[] = []
  readonly resizes: (typeof geometry)[] = []
  readonly blocked = Promise.withResolvers<void>()
  private waiting?: PromiseWithResolvers<void>
  private ended = false
  credit = WINDOW_BYTES
  closes = 0

  constructor(
    readonly id: string,
    readonly title: string,
    readonly readOnly: boolean,
    private readonly detach: () => void,
  ) {}

  push(bytes: Uint8Array = replay): void {
    if (this.next) return this.frame({ ...this.next, isCut: false, isCurrent: true, bytes })
    this.frame({ ...geometry, generation: 1, at: 0, isCut: true, isCurrent: true, bytes })
  }

  frame(value: TerminalFrame): void {
    const { cols, rows, generation, at, bytes } = value
    this.next = { cols, rows, generation, at: at + bytes.byteLength }
    this.controller.enqueue(value)
  }

  write(bytes: Uint8Array): number {
    const count = Math.min(this.credit, bytes.length)
    if (count) this.writes.push(bytes.slice(0, count))
    this.credit -= count
    return count
  }

  writable(): Promise<void> {
    if (this.ended || this.readOnly) return Promise.reject(new VfsErrnoError(Errno.EPIPE))
    this.waiting ??= Promise.withResolvers<void>()
    this.blocked.resolve()
    return this.waiting.promise
  }

  acknowledge(): void {
    this.credit = WINDOW_BYTES
    this.waiting?.resolve()
    this.waiting = undefined
  }

  resize(cols: number, rows: number): void {
    this.resizes.push({ cols, rows })
  }

  end(error?: Error): void {
    if (this.ended) return
    this.ended = true
    if (error) this.controller.error(error)
    else this.controller.close()
    this.waiting?.reject(new VfsErrnoError(Errno.EPIPE))
  }

  close(): void {
    this.closes++
    this.end()
    this.detach()
  }

  async closeAndDrain(): Promise<void> {
    this.close()
  }
}

export async function follower() {
  const app = fixture()
  const { presence, opened } = await joining(app)
  const view = new View()
  presence.view = view
  return { ...app, opened, presence, view }
}

/** A notification in the same phase counts. Never replace another consumer's subscription. */
export function changed(session: ReturnType<typeof fixture>['session'], ready: () => boolean) {
  const next = Promise.withResolvers<void>()
  const prior = session.onChange
  session.onChange = (state) => {
    prior?.(state)
    if (!ready()) return
    session.onChange = prior
    next.resolve()
  }
  return next.promise
}
