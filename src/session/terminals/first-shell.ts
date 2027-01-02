import { notifySafely } from '../announcer'
import type { DesktopBoot } from '../session-contract'
import { ShellReadiness } from '../shell-startup'
import type { ByteOutput, LocalDisplay, TerminalGeometry } from '../terminal-display'
import { ConsoleOutput, HeldOutput } from './held-output'
import type {
  ExtraTerminalCallbacks,
  ManagedTerminalPort,
  TrackedTerminal,
} from './local-terminals'
import { findLoginShell, reportUnread, type ProcessFiles } from './login-shell'

/** The page reserves one parser before init starts, then adopts it into the first window. */
export interface FirstShellDisplay extends LocalDisplay {
  proposal(): TerminalGeometry
  clear(): void
  bindReply(
    send: ((bytes: Uint8Array) => Promise<void>) | undefined,
    report?: (error: unknown) => void,
  ): void
}

export interface FirstWindow {
  readonly title: string
  readonly display: FirstShellDisplay
}

export async function prepareFirstWindow(
  desktop: DesktopBoot,
  prepare: ((signal: AbortSignal) => Promise<FirstShellDisplay>) | undefined,
  signal: AbortSignal,
): Promise<FirstWindow> {
  if (!prepare) throw new Error('Desktop needs a display for its first terminal.')
  const display = await prepare(signal)
  signal.throwIfAborted()
  return { title: desktop.firstWindowTitle, display }
}

/** What `LocalTerminals` does to a terminal for `FirstShell`. */
interface Terminals {
  port(entry: TrackedTerminal): ManagedTerminalPort
  close(entry: TrackedTerminal): Promise<void>
  found(entry: TrackedTerminal, pid: number): void
  share(): void
  report(error: unknown): void
}

export interface FirstShellPort {
  /** Settles once at the first prompt, or with Ended if the shell ended first. */
  readonly ready: Promise<ShellReadiness>
  /** Forward proposals while the choice is still pending. */
  resize(cols: number, rows: number): void
  /** The window adopts the reserved display. Only after this resolves may it encode typing. */
  open(
    geometry: TerminalGeometry,
    callbacks: ExtraTerminalCallbacks,
  ): Promise<ManagedTerminalPort | null>
  /** The window went before it had a port. End the shell wherever init starts it. */
  close(): Promise<void>
}

/** Only init's report or its child's controlling terminal can select the login shell. */
export class FirstShell implements FirstShellPort {
  private readonly known = Promise.withResolvers<TrackedTerminal | undefined>()
  private readonly prompt = Promise.withResolvers<ShellReadiness>()
  private readonly window = Promise.withResolvers<ExtraTerminalCallbacks>()
  private readonly held = new HeldOutput()
  private readonly printed: ConsoleOutput
  private selected?: TrackedTerminal
  private searching = false
  private closed = false
  private provisional = true
  readonly ready = this.prompt.promise

  constructor(
    private readonly meant: TrackedTerminal,
    private readonly console: TrackedTerminal,
    private readonly processes: ProcessFiles,
    private readonly terminals: Terminals,
    private readonly over: AbortSignal,
    private readonly display: FirstShellDisplay,
    log: () => ByteOutput | undefined,
  ) {
    this.printed = new ConsoleOutput(display, log)
    console.io.output = this.printed
    meant.io.output = this.held
    this.watch(meant)
    display.bindReply(
      (bytes) => (this.provisional ? console.io.reply(bytes) : Promise.resolve()),
      terminals.report,
    )
    void this.known.promise
      .then((entry) => entry?.io.ready ?? ShellReadiness.Ended)
      .then(this.prompt.resolve)
  }

  get geometry(): TerminalGeometry {
    return (this.selected ?? this.meant).io.geometry
  }

  resize(cols: number, rows: number): void {
    if (this.closed || this.over.aborted) return
    const entry = this.selected ?? this.meant
    entry.io.resize(cols, rows)
    if (this.searching) this.console.io.resize(cols, rows)
  }

  /** Init said that a shell started or failed on `entry`, or that terminal broke before it could. */
  reported(entry: TrackedTerminal): void {
    if (entry !== this.meant) return
    if (entry.closed) this.held.release()
    if (!this.over.aborted) this.choose(entry)
  }

  disconnected(): TrackedTerminal | undefined {
    const { meant, over } = this
    if (this.selected || meant.handshakeDone || meant.closed || over.aborted) return
    this.searching = true
    const { cols, rows } = this.geometry
    this.console.io.resize(cols, rows)
    void this.search().catch((error: unknown) => reportUnread(error, over))
    return meant
  }

  private async search(): Promise<void> {
    const { console, meant, over, processes, terminals } = this
    const shell = await findLoginShell(processes, [meant.path, console.path], over)
    if (!shell || over.aborted || this.selected) return
    const entry = shell.terminal === meant.path ? meant : console
    this.choose(entry)
    terminals.found(entry, shell.pid)
  }

  private choose(entry: TrackedTerminal): void {
    if (this.selected) return
    this.searching = false
    this.selected = entry
    if (entry === this.console) {
      this.printed.takeConsole()
      this.watch(entry)
      this.held.release()
      void this.terminals.close(this.meant)
    } else {
      this.printed.detach()
    }
    this.known.resolve(entry)
  }

  private unbind(): void {
    if (!this.provisional) return
    this.provisional = false
    this.display.bindReply(undefined)
  }

  private releaseWindow(): void {
    this.closed = true
    this.held.release()
    if (this.provisional) this.printed.detach()
    this.prompt.resolve(ShellReadiness.Ended)
    notifySafely(() => this.unbind())
  }

  /** Release backpressure before the boot starts draining either master. */
  retire(): void {
    this.printed.freezeLog()
    this.releaseWindow()
    this.known.resolve(undefined)
  }

  async open(
    geometry: TerminalGeometry,
    callbacks: ExtraTerminalCallbacks,
  ): Promise<ManagedTerminalPort | null> {
    if (!this.provisional || this.closed) return null
    this.resize(geometry.cols, geometry.rows)
    const entry = await this.known.promise
    if (!entry || this.closed || this.over.aborted) return null
    try {
      await this.printed.drain()
      if (!this.provisional || this.closed || this.over.aborted) return null
      if (callbacks.cancelled?.()) {
        await this.close()
        return null
      }
      this.adopt(entry, callbacks)
      return this.terminals.port(entry)
    } catch (error) {
      await this.close()
      throw error
    }
  }

  private adopt(entry: TrackedTerminal, callbacks: ExtraTerminalCallbacks): void {
    this.window.resolve(callbacks)
    // Both bindings can belong to the very same display.
    this.unbind()
    if (this.closed || entry.closed) return
    entry.bindReply = callbacks.bindReply
    entry.bindReply?.((bytes) => entry.io.reply(bytes))
    if (this.closed || entry.closed) return
    if (entry === this.meant) {
      this.display.clear()
      if (this.closed || entry.closed) return
      this.held.show(callbacks.output)
    } else {
      this.printed.adopt(callbacks.output)
    }
    entry.opened = true
    this.terminals.share()
  }

  async close(): Promise<void> {
    this.releaseWindow()
    const current = this.selected ?? this.meant
    current.io.stopInput()
    const entry = await this.known.promise
    if (entry) await this.terminals.close(entry)
  }

  /** Keep the news of a shell's end for its window, even one that opens later. */
  private watch(entry: TrackedTerminal): void {
    entry.onFailed = (message, startup) =>
      void this.window.promise.then(({ onFailed }) => onFailed?.(message, startup))
    entry.onExited = () => void this.window.promise.then(({ onExited }) => onExited())
  }
}
