import type {
  JsonValue,
  RemoteTerminal,
  RuntimeView,
  TerminalFrame,
} from '@waffle-os/runtime/workspaces'
import { fixture, joining } from '../fixture'

export const geometry = { cols: 91, rows: 31 }
export const encode = (text: string) => new TextEncoder().encode(text)
const RECENT = '\x1b[?2004h\x1b[?1h\x1b[6n'
export const recent = encode(RECENT)
/** What the display is given for recent output that starts with a cut. */
export const replay = encode('\x1bc' + RECENT)
export const reply = encode('\x1b[1;1R')

/** Give the session grants and metadata in either order, including synchronous detach notices. */
export class View implements RuntimeView {
  readonly surfaces = []
  state: JsonValue | undefined
  terminals: readonly RemoteTerminal[] = []
  onTerminalsChange: RuntimeView['onTerminalsChange']
  onStateChange: RuntimeView['onStateChange']
  disconnects = 0

  publish(state: JsonValue): void {
    this.state = state
    this.onStateChange?.(state)
  }

  grant(...terminals: RemoteTerminal[]): void {
    this.terminals = terminals
    this.onTerminalsChange?.(terminals)
  }

  disconnect(): void {
    this.disconnects++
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
  private at = 0
  private started = false
  credit = WINDOW_BYTES
  closes = 0

  constructor(
    readonly id: string,
    readonly title: string,
    readonly readOnly: boolean,
    private readonly detach: () => void,
  ) {}

  /** Output as the kernel sends it: the first frame of a view without a state is a cut. */
  push(bytes: Uint8Array = recent, isCurrent = true): void {
    const chunk = { ...geometry, at: this.at, generation: 0, bytes, isCurrent }
    const frame: TerminalFrame = this.started
      ? { ...chunk, isCut: false }
      : { ...chunk, isCut: true }
    this.controller.enqueue(frame)
    this.started = true
    this.at += bytes.length
  }

  /** The view fell too far behind: what comes next starts afresh. */
  cut(): void {
    this.started = false
  }

  write(bytes: Uint8Array): number {
    const count = Math.min(this.credit, bytes.length)
    if (count) this.writes.push(bytes.slice(0, count))
    this.credit -= count
    return count
  }

  writable(): Promise<void> {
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
  }

  close(): void {
    this.closes++
    this.waiting?.reject(new Error('terminal closed'))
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
