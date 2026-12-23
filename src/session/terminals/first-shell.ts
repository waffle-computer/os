import { HeldOutput, RecentOutput } from './held-output'
import type {
  ExtraTerminalCallbacks,
  ManagedTerminalPort,
  TrackedTerminal,
} from './local-terminals'
import { findLoginShell, type ProcessFiles } from './login-shell'
import { ShellReadiness } from '../shell-startup'
import type { TerminalGeometry } from '../terminal-io'

/** What `LocalTerminals` does to a terminal for `FirstShell`. */
interface Terminals {
  port(entry: TrackedTerminal): ManagedTerminalPort
  close(entry: TrackedTerminal): Promise<void>
  /** The process list has its shell, about which init can't report any more. */
  found(entry: TrackedTerminal, pid: number): void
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

/**
 * The login shell that init starts with every boot. Init gets a terminal of its own for it, `meant`.
 * An init that gave up on the page before it learned of that starts the shell on `/dev/console`, and
 * the window takes that one then. It is never both, because init starts no other shell without the
 * page.
 */
export class FirstShell implements FirstShellPort {
  private readonly known = Promise.withResolvers<TrackedTerminal | undefined>()
  private readonly prompt = Promise.withResolvers<ShellReadiness>()
  private readonly window = Promise.withResolvers<ExtraTerminalCallbacks>()
  private output = new HeldOutput()
  /** What the console printed so far. It comes first if the window takes the console. */
  private printed? = new RecentOutput()
  private entry: TrackedTerminal
  /** The size of the window's view, once that is there. */
  private size?: TerminalGeometry
  /** Init can't say any more which terminal it chose, so either may have the shell. */
  private searching = false
  readonly ready = this.prompt.promise

  constructor(
    private readonly meant: TrackedTerminal,
    private readonly console: TrackedTerminal,
    private readonly processes: ProcessFiles,
    private readonly terminals: Terminals,
    /** Aborts when the boot is over. */
    private readonly over: AbortSignal,
  ) {
    this.entry = meant
    void this.known.promise
      .then((entry) => entry?.io.ready ?? ShellReadiness.Ended)
      .then(this.prompt.resolve)
    const print = console.io.output
    console.io.output = (bytes) => {
      this.printed?.add(bytes)
      return print?.(bytes)
    }
    this.hold(meant, this.output)
  }

  get geometry(): TerminalGeometry {
    return this.entry.io.geometry
  }

  /** Init said that a shell started or failed on `entry`, or that terminal broke before it could. */
  reported(entry: TrackedTerminal): void {
    if (entry === this.meant) this.settle(entry)
  }

  /**
   * The connection to init ended. Without a report before that, init may have chosen either
   * terminal. Both stay open until the shell is there, and this returns the one meant for it.
   */
  disconnected(): TrackedTerminal | undefined {
    const { meant, over } = this
    if (meant.handshakeDone || meant.closed || over.aborted) return
    this.searching = true
    if (this.size) this.fit(this.size)
    void this.search().catch((error: unknown) =>
      globalThis.console.error('The process list could not be read.', error),
    )
    return meant
  }

  private async search(): Promise<void> {
    const { console, meant, over, processes, terminals } = this
    const shell = await findLoginShell(processes, [meant.path, console.path], over)
    if (!shell || over.aborted) return
    this.searching = false
    const entry = shell.terminal === meant.path ? meant : console
    if (entry === console) this.takeConsole()
    terminals.found(entry, shell.pid)
    this.settle(entry)
  }

  private takeConsole(): void {
    const { console, meant, terminals } = this
    this.output.release()
    void terminals.close(meant)
    this.output = new HeldOutput(this.printed?.chunks)
    this.entry = console
    console.opened = true
    this.hold(console, this.output)
  }

  /** The boot is over: nobody waits for output or a prompt any more. */
  retire(): void {
    this.output.release()
    this.settle(undefined)
  }

  async open(
    geometry: TerminalGeometry,
    callbacks: ExtraTerminalCallbacks,
  ): Promise<ManagedTerminalPort | null> {
    this.fit(geometry)
    const entry = await this.known.promise
    if (!entry || this.over.aborted || callbacks.cancelled?.()) return null
    const { io } = entry
    io.resize(geometry.cols, geometry.rows)
    if (!entry.closed) {
      entry.bindReply = callbacks.bindReply
      entry.bindReply?.((bytes) => io.reply(bytes))
    }
    this.output.show(callbacks.output)
    this.window.resolve(callbacks)
    return this.terminals.port(entry)
  }

  async close(): Promise<void> {
    this.prompt.resolve(ShellReadiness.Ended)
    this.entry.io.stopInput()
    const entry = await this.known.promise
    this.output.release()
    if (entry) await this.terminals.close(entry)
  }

  /** The shell draws its first prompt for this size, wherever init starts it. */
  private fit(size: TerminalGeometry): void {
    this.size = size
    const { cols, rows } = size
    this.entry.io.resize(cols, rows)
    if (this.searching) this.console.io.resize(cols, rows)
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
