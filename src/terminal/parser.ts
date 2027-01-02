import { SerializeStateDeferredError, type Terminal, type TerminalDataEvent } from 'ghostty-webgpu'
import type { ResolvedTerminalAppearance, TerminalStyles } from './appearance'
import { connectInput, type TerminalPort } from './input'
import { PromptHeader, type PromptObserver } from './prompt'

const BULK = 4096
const REPLY: TerminalDataEvent['origin'] = 'reply'

/** A renderer in a retired document may never finish opening. Its owner disposes it on abort. */
function finishOpen(opening: Promise<void>, signal: AbortSignal) {
  const cancelled = Promise.withResolvers<never>()
  const cancel = () => cancelled.reject(signal.reason)
  if (signal.aborted) cancel()
  else signal.addEventListener('abort', cancel, { once: true })
  return Promise.race([opening, cancelled.promise]).finally(() =>
    signal.removeEventListener('abort', cancel),
  )
}

export interface TerminalGeometry {
  readonly cols: number
  readonly rows: number
}

/** Fitting can start before the session or window is connected. Never infer a request from a grid. */
export class Proposals {
  constructor(
    readonly origin: TerminalGeometry,
    public latest = origin,
  ) {}

  notify?: (cols: number, rows: number) => void

  readonly offer = (size: TerminalGeometry) => {
    this.latest = size
    this.notify?.(size.cols, size.rows)
  }
}

interface Reply {
  send(bytes: Uint8Array): Promise<void>
  report(error: unknown): void
}

/** One Ghostty instance, from first output through adoption by its window. */
export class PreparedTerminal {
  #reply?: Reply
  #forward?: (event: TerminalDataEvent) => unknown
  #disposed = false
  #current: boolean
  #header?: PromptHeader
  #uncover?: { subscription: ReturnType<Terminal['onText']>; minimumRevision?: number }
  #unbind?: () => void

  constructor(
    readonly mount: HTMLElement,
    readonly terminal: Terminal,
    readonly appearance: ResolvedTerminalAppearance,
    private readonly styles: TerminalStyles,
    private readonly sizes: Proposals,
    public grant?: AbortSignal,
    private readonly prompt?: PromptObserver,
  ) {
    this.#current = !grant
    terminal.onData((event) => this.#receive(event))
    if (grant) this.#watchPicture()
  }

  async open(signal?: AbortSignal) {
    signal?.throwIfAborted()
    const terminal = this.terminal
    terminal.setAccessibleLabel('Waffle OS terminal')
    const opening = terminal.open(this.mount)
    // A held restore has no prior safe picture. Remain measurable while the suffix arrives.
    if (this.grant && terminal.element) terminal.element.style.opacity = '0'
    if (signal) await finishOpen(opening, signal)
    else await opening
    signal?.throwIfAborted()
    this.#unbind = this.styles.bind(terminal, this.appearance)
  }

  #watchPicture(minimumRevision?: number) {
    const subscription = this.terminal.onText(() => this.#reveal())
    this.#uncover = { subscription, minimumRevision }
  }

  /** Keep the textarea measurable for promotion without exposing the retired screen. */
  conceal() {
    this.prompt?.clear()
    this.#current = false
    this.#uncover?.subscription.dispose()
    this.#uncover = undefined
    const root = this.terminal.element
    if (root) root.style.opacity = '0'
  }

  #reveal() {
    if (!this.#uncover || !this.#current || this.#disposed || this.grant?.aborted) return
    const { subscription, minimumRevision } = this.#uncover
    const frame = this.terminal.submittedFrame
    if (!frame || (minimumRevision !== undefined && frame.nativeRevision < minimumRevision)) return
    subscription.dispose()
    this.#uncover = undefined
    const root = this.terminal.element
    if (root) root.style.opacity = ''
  }

  readonly visibleLines = (): readonly string[] => {
    if (!this.#current || this.#uncover || this.grant?.aborted) return []
    return this.terminal.visibleLines()
  }

  get replaying() {
    return this.grant !== undefined && !this.#current && !this.grant.aborted
  }

  current() {
    this.#current = true
    this.#reveal()
  }

  readonly proposal = () => this.sizes.latest

  attach(callbacks: TerminalPort, resize: (cols: number, rows: number) => void) {
    this.sizes.notify = (cols, rows) => {
      if (!this.grant?.aborted) resize(cols, rows)
    }
    return connectInput(this.terminal, callbacks, (route) => {
      this.#forward = route
      return {
        dispose: () => {
          this.#forward = undefined
        },
      }
    })
  }

  readonly bindReply = (
    send: Reply['send'] | undefined,
    report: Reply['report'] = (error) => globalThis.reportError(error),
  ) => {
    this.#reply = send ? { send, report } : undefined
  }

  #receive(event: TerminalDataEvent) {
    if (this.#disposed || !this.#current || this.grant?.aborted) return
    if (event.origin !== REPLY) {
      this.prompt?.editing()
      return this.#forward?.(event)
    }
    if (this.grant) return
    const reply = this.#reply
    if (!reply) return this.#forward?.(event)
    return reply.send(event.bytes).catch(reply.report)
  }

  readonly write = async (bytes: Uint8Array) => {
    const signal = this.grant
    signal?.throwIfAborted()
    if (bytes.length >= BULK) {
      this.#header?.restore()
      this.prompt?.clear()
      await this.terminal.writeBatched(bytes, { signal })
    } else if (bytes.length) this.terminal.write(this.#header?.prepare(bytes) ?? bytes)
    signal?.throwIfAborted()
    // Replay has no local filesystem. A promoted console keeps this parser.
    if (signal || !this.prompt || this.#disposed || !this.#current) return
    if (this.terminal.inputModes.alternateScreen) return this.prompt.clear()
    this.#header ??= new PromptHeader(this.terminal)
    this.prompt.written(bytes, this.#header)
    this.#header.paint()
  }

  matches({ cols, rows }: TerminalGeometry) {
    const size = this.terminal.geometry()
    return size.columns === cols && size.rows === rows
  }

  readonly applySize = (size: TerminalGeometry) => {
    const { columns, rows } = this.terminal.appearance.grid
    if (columns === size.cols && rows === size.rows) return
    this.#header?.restore()
    this.terminal.setAppearance({ grid: { columns: size.cols, rows: size.rows } })
    this.#header?.paint()
  }

  /** Null asks for another attempt after progress. Undefined declines this capture. */
  readonly serialize = (expected: TerminalGeometry): Uint8Array | null | undefined => {
    if (this.#disposed || this.grant || !this.matches(expected)) return
    try {
      this.#header?.restore()
      return this.terminal.serializeState()
    } catch (error) {
      if (error instanceof SerializeStateDeferredError) return null
      throw error
    } finally {
      this.#header?.paint()
    }
  }

  /** Keep the live input field, including its borrowed edit, during promotion. */
  readonly clear = () => {
    this.conceal()
    this.#header = undefined
    const { revision } = this.terminal.reset()
    const { font, theme } = this.styles.snapshot()
    this.terminal.setAppearance({
      font,
      theme,
      grid: { columns: this.sizes.origin.cols, rows: this.sizes.origin.rows },
    })
    this.grant = undefined
    // The last submitted frame can still belong to the former grant.
    this.#watchPicture(revision)
    this.current()
  }

  dispose() {
    if (this.#disposed) return
    this.#disposed = true
    this.prompt?.clear()
    this.sizes.notify = undefined
    this.#reply = undefined
    this.#forward = undefined
    this.#uncover?.subscription.dispose()
    this.#unbind?.()
    this.terminal.dispose()
  }
}
