import type { BootedSystem, BootedTerminal, RuntimeFileError } from '@waffle-os/runtime'
import { shareTerminal, type LeaderLease } from '@waffle-os/runtime/workspaces'
import { notifySafely } from '../announcer'
import type { Attempt } from '../attempt'
import type { TerminalOrigin } from '../commands/desktop-command'
import { FirstShell, type FirstShellPort, type FirstWindow } from './first-shell'
import { LifecycleEvent, type HostControlServer, type InitLifecycleEvent } from '../host-control'
import { reportUnread, shellEnded, type ProcessFiles } from './login-shell'
import { ShellReadiness, type ShellSignal, type StartupOptions } from '../shell-startup'
import { describe } from '../storage'
import { TerminalClosures } from './terminal-closures'
import type { LocalDisplay, TerminalGeometry } from '../terminal-display'
import { TerminalIo, WasiErrno } from '../terminal-io'
import { TerminalShares, type LocalTerminal } from './terminal-shares'

const CONSOLE_TTY = '/dev/console'
/** Another tab in Desktop mode shows the console's shell in a window. */
const CONSOLE_TITLE = 'Console'
const ATTACHMENT_ENDED = 'Session ended before console attachment.'

export interface ManagedTerminalPort {
  readonly tty: string
  readonly generation: number
  /** Takes input at once; `io.ready` says when the shell takes it. */
  readonly io: TerminalIo
  close(): Promise<void>
}

/** Why init could not start a terminal's shell. */
export interface ShellFailure {
  readonly error: string
  readonly errno?: number
  /** The file of the runtime that the shell needed and that did not load. */
  readonly file?: RuntimeFileError
}

/** Only failures to start the shell carry a second argument. */
type TerminalFailureHandler = (message: string, startup?: Omit<ShellFailure, 'error'>) => void

type BindReply = (reply: TerminalIo['reply'] | undefined) => void

export interface TrackedTerminal extends LocalTerminal {
  readonly key: string
  readonly tty: string
  readonly generation: number
  /** Its name among the pseudo-terminals. `/dev/console` has one too. */
  readonly path: string
  readonly io: TerminalIo
  /** Its shell, from init's report or the process list. */
  pid?: number
  bindReply?: BindReply
  closed: boolean
  drainPromise?: Promise<void>
  onExited?: () => void
  onFailed?: TerminalFailureHandler
}

function terminalKey(tty: string, generation: number): string {
  return `${tty}#${generation}`
}

export interface ExtraTerminalCallbacks {
  readonly output: LocalDisplay
  readonly title?: string
  /** Register only the display's answer path before the first read. Cleared on retirement. */
  readonly bindReply?: BindReply
  readonly onExited: () => void
  readonly onFailed?: TerminalFailureHandler
  readonly cancelled?: () => boolean
}

interface TerminalHost {
  readonly canRequestTerminal: boolean
  readonly terminalOpenError?: string
  onPrimaryExited?: (failure?: ShellFailure) => void
  onShellStarted?: () => void
  onOutputError?: (error: unknown) => void
}

/** All local masters for one boot, from allocation through the last init report and drain. */
export class LocalTerminals {
  private readonly shares = new TerminalShares()
  private readonly terminals = new Map<string, TrackedTerminal>()
  private readonly terminalClosures = new TerminalClosures()
  private readonly terminalDrains = new Set<Promise<void>>()
  private retired = false
  private readonly over = new AbortController()
  private first?: FirstShell
  private readonly prompt = Promise.withResolvers<ShellReadiness>()

  /** The first local shell to take input, or Ended if the boot ends without one. */
  readonly firstPrompt = this.prompt.promise

  constructor(
    private readonly boot: BootedSystem,
    private readonly hostControl: HostControlServer,
    private readonly host: TerminalHost,
    private readonly loads: Pick<Attempt, 'fileError' | 'shellStarted'>,
    private readonly startup: StartupOptions,
    private readonly processes: ProcessFiles,
    private readonly format: string,
    private readonly shareTerminals: () => void,
  ) {}

  serve(lease: LeaderLease | undefined, serving: boolean): void {
    this.shares.reconcile(lease, serving ? this.terminals.values() : undefined)
  }

  parkedChanged(): void {
    for (const { io } of this.terminals.values()) io.parkedChanged()
  }

  cancelWaits(): void {
    this.terminalClosures.clear()
  }

  /** The boot's first shell, if a window shows it. In Console mode the console does. */
  get firstShell(): FirstShellPort | undefined {
    return this.first
  }

  async origin(peer: number, signal: AbortSignal): Promise<TerminalOrigin | undefined> {
    const { terminalOrigin } = await import('./peer-terminal')
    const lifetime = AbortSignal.any([signal, this.over.signal])
    return terminalOrigin(this.processes, this.terminals, peer, lifetime)
  }

  /** A status request names no tty, so only a single live shell has an unambiguous grid. */
  get statusGeometry(): TerminalGeometry | undefined {
    let sole: TerminalIo | undefined
    for (const { opened, io } of this.terminals.values()) {
      if (!opened || !io.attached) continue
      if (sole) return undefined
      sole = io
    }
    return sole?.geometry
  }

  /**
   * Attaches the console, and tells init where its login shell goes: to `primary`, or to the
   * terminal of a first window. Then the console prints to `primary`'s output and is
   * one boot's only, so that the window can take it over without holding the next one.
   */
  async attachConsole(
    primary: TerminalIo,
    current: () => boolean,
    first?: FirstWindow,
  ): Promise<void> {
    const io = first ? new TerminalIo(first.display.proposal(), this.startup) : primary
    const shared = shareTerminal(this.boot.console, {
      title: first?.title ?? CONSOLE_TITLE,
      checkpoint: io.checkpoint(this.format),
    })
    const consoleReady = await shared.local.ready.catch((error: unknown) => {
      shared.local.close()
      throw error
    })
    if (!current()) {
      shared.local.close()
      throw new Error(ATTACHMENT_ENDED)
    }
    const { generation, slavePath } = consoleReady
    const console: TrackedTerminal = {
      key: terminalKey(CONSOLE_TTY, generation),
      tty: CONSOLE_TTY,
      generation,
      path: slavePath,
      primary: !first,
      shared,
      opened: !first,
      io,
      handshakeDone: true,
      callerClosed: false,
      closed: false,
    }
    if (first) return this.openFirst(console, first, primary, current)
    let failure: ShellFailure | undefined
    console.onFailed = (error, startup) => {
      failure = { error, errno: startup?.errno, file: startup?.file }
    }
    console.onExited = () => {
      // Automatic power-off revokes every grant. Let viewers take the last answer first.
      void shared.settled.then(() => {
        if (!this.over.signal.aborted) notifySafely(() => this.host.onPrimaryExited?.(failure))
      })
    }
    this.attachTerminal(console)
    this.nameShell(console)
    this.watchPrompt(io)
  }

  private watchPrompt(shell: Pick<ShellSignal, 'ready'>): void {
    void shell.ready.then((state) => {
      if (state === ShellReadiness.Ready) this.prompt.resolve(state)
    })
  }

  /** Init starts its one login shell on this terminal. */
  private nameShell({ tty, generation }: TrackedTerminal): void {
    const { initImageGeneration } = this.boot
    this.hostControl.setBootContext({
      initImageGeneration,
      consoleTty: tty,
      consoleGeneration: generation,
    })
  }

  /** Both candidates start at byte zero. Only the one init chose can be shared. */
  private async openFirst(
    console: TrackedTerminal,
    first: FirstWindow,
    primary: TerminalIo,
    current: () => boolean,
  ): Promise<void> {
    let tty: BootedTerminal | undefined
    try {
      tty = this.boot.openTerminal(first.display.proposal())
      const ready = await tty.ready
      if (!current()) throw new Error(ATTACHMENT_ENDED)
      return this.bindFirst(console, first, primary, tty, ready)
    } catch (error) {
      if (!this.first) {
        tty?.close()
        console.shared.local.close()
      }
      throw error
    }
  }

  private bindFirst(
    console: TrackedTerminal,
    { title, display }: FirstWindow,
    primary: TerminalIo,
    tty: BootedTerminal,
    ready: Awaited<BootedTerminal['ready']>,
  ): void {
    console.onFailed = (message) => this.host.onOutputError?.(new Error(message))
    const geometry = display.proposal()
    console.io.resize(geometry.cols, geometry.rows)
    const io = new TerminalIo(geometry, this.startup)
    const entry: TrackedTerminal = {
      key: terminalKey(ready.slavePath, ready.generation),
      tty: ready.slavePath,
      generation: ready.generation,
      path: ready.slavePath,
      primary: false,
      shared: shareTerminal(tty, { title, checkpoint: io.checkpoint(this.format) }),
      opened: false,
      io,
      handshakeDone: false,
      callerClosed: false,
      closed: false,
    }
    const terminals = {
      port: (shown: TrackedTerminal) => this.portOf(shown),
      close: (shown: TrackedTerminal) => this.closeTrackedTerminal(shown),
      found: (shown: TrackedTerminal, pid: number) => this.found(shown, pid),
      share: this.shareTerminals,
      report: (error: unknown) => this.host.onOutputError?.(error),
    }
    this.first = new FirstShell(
      entry,
      console,
      this.processes,
      terminals,
      this.over.signal,
      display,
      () => primary.output,
    )
    this.attachTerminal(console)
    this.attachTerminal(entry)
    this.nameShell(entry)
    this.watchPrompt(this.first)
  }

  private found(entry: TrackedTerminal, pid: number): void {
    entry.pid = pid
    entry.handshakeDone = true
    this.shareTerminals()
    this.watchShell(entry, pid)
  }

  /** Init can't report the end of this shell any more, so the process list has to tell. */
  private watchShell(entry: TrackedTerminal, pid: number): void {
    const { signal } = this.over
    void shellEnded(this.processes, pid, signal).then(
      () => this.shellGone(entry),
      (error: unknown) => reportUnread(error, signal),
    )
  }

  private shellGone(entry: TrackedTerminal): void {
    if (this.over.signal.aborted || entry.closed) return
    this.finishTerminalDrain(entry)
  }

  private portOf(entry: TrackedTerminal): ManagedTerminalPort {
    const { tty, generation, io } = entry
    return { tty, generation, io, close: () => this.closeTrackedTerminal(entry) }
  }

  private attachTerminal(entry: TrackedTerminal): void {
    const { io, shared } = entry
    this.terminals.set(entry.key, entry)
    io.onError = (error) => this.handleTerminalOutputError(entry, error)
    io.onEnd = () => {
      this.shares.finish(entry.shared, this.shareTerminals)
      this.shareTerminals()
      this.unbindReply(entry)
    }
    io.attach(shared.local)
    void io.ready.then(() => {
      if (this.terminals.get(entry.key) === entry) this.shareTerminals()
    })
  }

  private unbindReply(entry: TrackedTerminal): void {
    const { bindReply } = entry
    entry.bindReply = undefined
    if (bindReply) notifySafely(() => bindReply(undefined))
  }

  private retireTerminal(entry: TrackedTerminal): void {
    entry.closed = true
    this.terminals.delete(entry.key)
    this.first?.reported(entry)
    this.shareTerminals()
    this.unbindReply(entry)
  }

  private trackDrain(task: Promise<void>): Promise<void> {
    const tracked = task.catch(() => {})
    this.terminalDrains.add(tracked)
    void tracked.finally(() => {
      this.terminalDrains.delete(tracked)
    })
    return tracked
  }

  async drain(): Promise<void> {
    this.over.abort()
    this.prompt.resolve(ShellReadiness.Ended)
    this.first?.retire()
    for (const entry of Array.from(this.terminals.values())) {
      this.retireTerminal(entry)
      entry.drainPromise = this.trackDrain(entry.io.closeAndDrain())
    }
    while (this.terminalDrains.size > 0) {
      await Promise.all(Array.from(this.terminalDrains))
    }
    this.retired = true
  }

  private watchTerminalClose(entry: TrackedTerminal): void {
    if (entry.primary || entry.closed || entry.callerClosed) return
    if (!this.canOpen) return
    this.terminalClosures.start(entry.key)
  }

  private async masterClosed(entry: TrackedTerminal): Promise<void> {
    if (this.retired) return
    this.terminalClosures.drained(entry.key)
    if (!this.hostControl.lifecycleAvailable) return
    await this.hostControl.sendCloseTty(entry.tty, entry.generation)
  }

  private finishTerminalDrain(entry: TrackedTerminal, failure?: ShellFailure): void {
    this.shares.finish(entry.shared, this.shareTerminals)
    this.retireTerminal(entry)
    entry.drainPromise = this.trackDrain(
      entry.io.closeAndDrain().finally(() => {
        if (this.retired) return
        this.terminalClosures.drained(entry.key)
        if (entry.callerClosed) return
        // If another shell started during the drain, the runtime has the file by now.
        const file = this.loads.shellStarted ? undefined : failure?.file
        if (failure) notifySafely(() => entry.onFailed?.(failure.error, { ...failure, file }))
        notifySafely(entry.onExited)
      }),
    )
  }

  lifecycle(event: InitLifecycleEvent): void {
    if (this.retired) return
    const key = terminalKey(event.tty, event.generation)
    const entry = this.terminals.get(key)
    if (event.event === LifecycleEvent.TtyStarted) {
      this.firstStarted()
      if (!entry) return
      entry.handshakeDone = true
      entry.pid = event.pid
      this.first?.reported(entry)
      if (entry.callerClosed) void this.closeTrackedTerminal(entry)
      else this.shareTerminals()
      return
    }
    // The shell of a closed window takes its file error too.
    const failure = event.event === LifecycleEvent.TtyFailed ? this.startFailure(event) : undefined
    if (entry) this.watchTerminalClose(entry)
    this.terminalClosures.exited(key)
    if (!entry) return
    entry.handshakeDone = true
    this.finishTerminalDrain(entry, failure)
  }

  private firstStarted(): void {
    const { loads } = this
    if (loads.shellStarted) return
    loads.shellStarted = true
    loads.fileError = undefined
    notifySafely(() => this.host.onShellStarted?.())
  }

  private startFailure({ tty, error, errno }: ShellFailure & { readonly tty: string }) {
    console.error(`The shell of ${tty} could not start: ${error}`)
    if (errno !== WasiErrno.EIO) return { error, errno }
    const file = this.loads.fileError
    this.loads.fileError = undefined
    return { error, errno, file }
  }

  disconnected(): void {
    if (this.retired) return
    this.cancelWaits()
    const sought = this.first?.disconnected()
    const reason = this.host.terminalOpenError
    for (const entry of Array.from(this.terminals.values())) {
      // The end of Console mode's shell powers off, which must not get ahead of a halt or reboot.
      if (entry.pid !== undefined && !entry.primary) this.watchShell(entry, entry.pid)
      if (entry.handshakeDone || entry.closed || entry === sought) continue
      entry.handshakeDone = true
      this.finishTerminalDrain(entry, reason ? { error: reason } : undefined)
    }
  }

  private handleTerminalOutputError(entry: TrackedTerminal, error: unknown): void {
    if (entry.closed) return
    this.watchTerminalClose(entry)
    this.retireTerminal(entry)
    if (entry.primary) {
      notifySafely(() => this.host.onOutputError?.(error))
    } else if (!entry.callerClosed) {
      notifySafely(() => entry.onFailed?.(describe(error)))
    }
    entry.drainPromise = this.trackDrain(
      entry.io
        .closeImmediate()
        .then(() => this.masterClosed(entry))
        .finally(() => {
          if (!this.retired && !entry.callerClosed) {
            notifySafely(entry.onExited)
          }
        }),
    )
  }

  private closeTrackedTerminal(entry: TrackedTerminal): Promise<void> {
    this.watchTerminalClose(entry)
    entry.callerClosed = true
    if (entry.closed) return entry.drainPromise ?? Promise.resolve()
    if (!entry.handshakeDone && this.hostControl.lifecycleAvailable) {
      entry.io.stopInput()
      this.unbindReply(entry)
      return Promise.resolve()
    }
    this.retireTerminal(entry)
    entry.drainPromise = this.trackDrain(
      entry.io.closeAndDrain().then(() => this.masterClosed(entry)),
    )
    return entry.drainPromise
  }

  private get canOpen(): boolean {
    return !this.retired && this.hostControl.lifecycleAvailable && this.host.canRequestTerminal
  }

  async open(
    geometry: TerminalGeometry,
    callbacks: ExtraTerminalCallbacks,
  ): Promise<ManagedTerminalPort | null> {
    const { boot, hostControl } = this
    const canOpen = () => this.canOpen && !callbacks.cancelled?.()
    const opened = await this.terminalClosures.open(boot, geometry, canOpen)
    if (!opened) return null
    const { tty, ready } = opened
    if (!canOpen()) {
      tty.close()
      return null
    }
    const io = new TerminalIo(geometry, this.startup)
    io.output = callbacks.output
    const key = terminalKey(ready.slavePath, ready.generation)
    const entry: TrackedTerminal = {
      key,
      tty: ready.slavePath,
      generation: ready.generation,
      path: ready.slavePath,
      primary: false,
      shared: shareTerminal(tty, {
        title: callbacks.title,
        checkpoint: io.checkpoint(this.format),
      }),
      bindReply: callbacks.bindReply,
      opened: false,
      io,
      handshakeDone: false,
      callerClosed: false,
      closed: false,
      onExited: callbacks.onExited,
      onFailed: callbacks.onFailed,
    }
    let sent = false
    try {
      entry.bindReply?.((bytes) => io.reply(bytes))
      if (canOpen()) {
        this.attachTerminal(entry)
        sent = await hostControl.sendOpenTty(entry.tty, entry.generation)
      }
    } finally {
      if (!sent && !entry.closed) {
        this.retireTerminal(entry)
        if (io.attached) entry.drainPromise = this.trackDrain(io.closeAndDrain())
        else entry.shared.local.close()
      }
    }
    if (entry.closed) {
      await entry.drainPromise
      return null
    }
    if (!canOpen()) {
      await this.closeTrackedTerminal(entry)
      return null
    }
    entry.opened = true
    this.watchPrompt(io)
    this.shareTerminals()
    return this.portOf(entry)
  }
}
