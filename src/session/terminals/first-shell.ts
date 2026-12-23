import { consoleShellEnded, type ProcessFiles } from './console-shell'
import { HeldOutput } from './held-output'
import type {
  ExtraTerminalCallbacks,
  ManagedTerminalPort,
  TrackedTerminal,
} from './local-terminals'
import { ShellReadiness } from '../shell-startup'
import type { TerminalGeometry } from '../terminal-io'

/** What `LocalTerminals` does to a terminal for `FirstShell`. */
interface Terminals {
  port(entry: TrackedTerminal): ManagedTerminalPort
  close(entry: TrackedTerminal): Promise<void>
  /** Its shell ended without a word from init. */
  exited(entry: TrackedTerminal): void
}

/** The boot's first shell, for the window that shows it. */
export interface FirstShellPort {
  /** Settles once: at the shell's first prompt, or `Ended` if there is none to come. */
  readonly ready: Promise<ShellReadiness>
  /**
   * The window's view is there. Resolves once it is certain which terminal the shell got, or with
   * `null` if the boot ended or the window closed first.
   */
  open(
    geometry: TerminalGeometry,
    callbacks: ExtraTerminalCallbacks,
  ): Promise<ManagedTerminalPort | null>
  /** The window went before it had a port: the shell ends wherever init starts it. */
  close(): Promise<void>
}

/** Desktop mode shows the boot's first shell in a window, and the console only prints. */
export interface FirstWindow {
  readonly title: string
  readonly processes: ProcessFiles
}

/**
 * The login shell that init starts with every boot. Init gets a terminal of its own for it. An init
 * that gave up on the page before it learned of that starts the shell on `/dev/console`, and the
 * window takes that one then. It is never both, because init starts no other shell without the page.
 */
export class FirstShell implements FirstShellPort {
  private readonly known = Promise.withResolvers<TrackedTerminal | undefined>()
  private readonly window = Promise.withResolvers<ExtraTerminalCallbacks>()
  private output = new HeldOutput()
  /** What the console printed so far. It comes first if the window takes the console. */
  private printed?: Uint8Array[] = []
  private readonly boot = new AbortController()
  private entry: TrackedTerminal
  readonly ready: Promise<ShellReadiness>

  constructor(
    private readonly meant: TrackedTerminal,
    private readonly console: TrackedTerminal,
    private readonly processes: ProcessFiles,
    private readonly terminals: Terminals,
  ) {
    this.entry = meant
    this.ready = this.known.promise.then((entry) => entry?.io.ready ?? ShellReadiness.Ended)
    const print = console.io.output
    console.io.output = (bytes) => {
      this.printed?.push(bytes)
      return print?.(bytes)
    }
    this.hold(meant, this.output)
  }

  get geometry(): TerminalGeometry {
    return this.entry.io.geometry
  }

  /** Init said that a shell started or failed on `entry`. */
  reported(entry: TrackedTerminal): void {
    if (entry === this.meant) this.settle(entry)
  }

  /** The connection to init ended. Without a report before that, the shell is on the console. */
  disconnected(): void {
    const { console, meant, terminals, boot } = this
    if (meant.handshakeDone || boot.signal.aborted) return
    this.output.release()
    void terminals.close(meant)
    this.output = new HeldOutput(this.printed)
    this.entry = console
    console.opened = true
    this.hold(console, this.output)
    this.settle(console)
    void consoleShellEnded(this.processes, boot.signal).then(
      () => terminals.exited(console),
      (error: unknown) => globalThis.console.error('The process list could not be read.', error),
    )
  }

  /** The boot is over: nobody waits for output or a prompt any more. */
  retire(): void {
    this.boot.abort()
    this.output.release()
    this.settle(undefined)
  }

  async open(
    geometry: TerminalGeometry,
    callbacks: ExtraTerminalCallbacks,
  ): Promise<ManagedTerminalPort | null> {
    const { cols, rows } = geometry
    // The shell draws its first prompt for this size.
    this.entry.io.resize(cols, rows)
    const entry = await this.known.promise
    if (!entry || this.boot.signal.aborted || callbacks.cancelled?.()) return null
    const { io } = entry
    io.resize(cols, rows)
    if (!entry.closed) {
      entry.bindReply = callbacks.bindReply
      entry.bindReply?.((bytes) => io.reply(bytes))
    }
    this.output.show(callbacks.output)
    this.window.resolve(callbacks)
    return this.terminals.port(entry)
  }

  async close(): Promise<void> {
    this.entry.io.stopInput()
    const entry = await this.known.promise
    this.output.release()
    if (entry) await this.terminals.close(entry)
  }

  /** Keeps what `entry` prints, and the news of its end, for the window. */
  private hold(entry: TrackedTerminal, output: HeldOutput): void {
    entry.io.output = output.write
    entry.onFailed = (message, startup) =>
      void this.window.promise.then(({ onFailed }) => onFailed?.(message, startup))
    entry.onExited = () => void this.window.promise.then(({ onExited }) => onExited())
  }

  private settle(entry: TrackedTerminal | undefined): void {
    this.printed = undefined
    this.known.resolve(entry)
  }
}
