import { errno } from '../session/disk'
import type { ManagedTerminalPort, Session } from '../session/session'
import { ShellReadiness } from '../session/shell-startup'
import { Phase } from '../session/state'
import { describe, sentences } from '../session/storage'
import { WasiErrno } from '../session/terminal-io'
import { openTerminal, type View } from '../terminal/terminal'
import type { KeyTarget } from './accessory'
import { EarlyField } from './early-field'
import { EarlyInput, type InputSink } from './early-input'
import type { ShellWm } from './shell/wm'

const TERMINAL_ID_PREFIX = 'terminal-'
const TERMINAL_TITLE_PREFIX = 'Terminal '
const MOUNT_CLASS = 'wos-terminal-mount'

function refusal(number: number, reason?: string, code?: unknown): string {
  if (code === WasiErrno.ENOSPC) return 'Too many terminals are open. Close one to open another.'
  if (code === WasiErrno.ENOMEM || code === WasiErrno.EAGAIN) {
    return "There's no room for another terminal. Close a terminal or app and try again."
  }
  return sentences(`${TERMINAL_TITLE_PREFIX}${number} could not open.`, reason)
}

/**
 * A terminal window, from the moment it is asked for. Its view and then its port come later; until
 * the port does, what is typed into it waits in `early`, and goes with the window if it closes.
 */
interface TerminalWindow {
  readonly id: string
  readonly number: number
  readonly mount: HTMLElement
  readonly early: EarlyInput
  /** Takes the keyboard until the view opens. */
  field: EarlyField | undefined
  view: View | undefined
  port: ManagedTerminalPort | undefined
  /** Set once the window is gone, so late callbacks write nothing. */
  disposed: boolean
}

export interface ConsoleOptions {
  readonly session: () => Session | undefined
  /** Where typing on the console goes while it stands in for a shell with no terminal yet. */
  readonly standIn: () => InputSink | undefined
  readonly controlChanged: (armed: boolean) => void
}

export interface TerminalsOptions extends Omit<ConsoleOptions, 'standIn'> {
  readonly wm: ShellWm
  /** What the console took before this boot's first shell had a terminal. */
  readonly first: EarlyInput
  /** Whether `/dev/console` is what the user is looking at. */
  readonly consoleInFront: () => boolean
  /** `Terminals.shell` changed; a boot starts at `Starting`. */
  readonly shellChanged: (readiness: ShellReadiness) => void
  /** A terminal window could not open and is gone. */
  readonly refused: (message: string) => void
  /** The one refused was the last one: nothing else has the keyboard. */
  readonly noneOpened: () => void
  /** Reports an error on the console. */
  readonly report: (message: string) => void
}

function isLive(session: Session, bootId: number | undefined): boolean {
  const { state } = session
  return state.phase === Phase.Ready && !state.closing && state.bootId === bootId
}

/** Opens the `/dev/console` view in `mount` before any session exists. */
export async function openConsole(mount: HTMLElement, options: ConsoleOptions): Promise<View> {
  const listeners = new AbortController()
  const { signal } = listeners
  keepFocusOnPress(mount, signal)
  const live = () => options.session()
  const attached = () => live()?.state.phase === Phase.Ready && Boolean(live()?.attached)
  const own: InputSink = (bytes) => live()?.writeInput(bytes) ?? Promise.resolve()
  const console = await openTerminal(mount, {
    resize: (cols, rows) => live()?.resize(cols, rows),
    attached: () => Boolean(options.standIn()) || attached(),
    writeInput: (bytes) => (options.standIn() ?? own)(bytes),
    writeReply: (bytes) => live()?.writeReply(bytes) ?? Promise.resolve(),
    controlChanged: (armed) => options.controlChanged(armed),
    report: (error) => console.notice(describe(error)),
  }).catch((error: unknown) => {
    listeners.abort()
    throw error
  })
  mount.addEventListener(
    'click',
    (event) => {
      if (event.target === mount) console.focus()
    },
    { signal },
  )
  return {
    ...console,
    dispose() {
      listeners.abort()
      console.dispose()
    },
  }
}

/**
 * The console is never a window, so its padding gets what a window body gets from the window
 * manager: a compatibility `mousedown` there never blurs the input, and (once the view is open) a
 * tap there focuses it.
 */
function keepFocusOnPress(mount: HTMLElement, signal: AbortSignal): void {
  mount.addEventListener(
    'mousedown',
    (event) => {
      if (event.target === mount) event.preventDefault()
    },
    { signal },
  )
}

/**
 * `/dev/console` (one Ghostty view that is never a window) and the terminal windows of the
 * current boot: opening them on a live boot, closing them, and their focus order.
 */
export class Terminals {
  readonly console: View
  readonly #options: TerminalsOptions
  readonly #windows = new Map<string, TerminalWindow>()
  /** Terminal windows, most recently focused first. */
  #recent: readonly string[] = []
  #nextId = 1
  #nextNumber = 1
  readonly #returnedNumbers: number[] = []
  /** The boot whose terminals these are, until it stops. */
  #bootId: number | undefined
  #first: EarlyInput | undefined
  /**
   * The boot's first terminal window, from when it takes the keyboard until the console comes in
   * front: the console's input may still send what was typed on it before, which is for this
   * window.
   */
  #standIn: TerminalWindow | undefined
  /** The console is the boot's first terminal, not only where the system writes. */
  #usesConsole = false
  /** The console's shell exited this boot. */
  #consoleEnded = false
  #shell: ShellReadiness = ShellReadiness.Starting

  constructor(console: View, options: TerminalsOptions) {
    this.console = console
    this.#options = options
    this.#first = options.first
  }

  has(id: string): boolean {
    return this.#windows.has(id)
  }

  /** Focuses the terminal window `id`; returns false when `id` is not a terminal window. */
  focus(id: string): boolean {
    const term = this.#windows.get(id)
    if (!term) return false
    const input = term.view ?? term.field
    input?.focus()
    this.#recent = [id].concat(this.#recent.filter((other) => other !== id))
    return true
  }

  /** The focused terminal window's view, else the most recently focused one's, else the console. */
  visible(focusedId: string | null): View {
    return this.#windowInView(focusedId)?.view ?? this.console
  }

  /** Where the touch keys go: like `visible`, but a window still opening takes them itself. */
  keyTarget(focusedId: string | null): KeyTarget {
    const term = this.#windowInView(focusedId)
    return term?.view ?? term?.field ?? this.console
  }

  #windowInView(focusedId: string | null): TerminalWindow | undefined {
    return this.#focused(focusedId) ?? this.#latest()
  }

  #focused(focusedId: string | null): TerminalWindow | undefined {
    return focusedId === null ? undefined : this.#windows.get(focusedId)
  }

  #latest(): TerminalWindow | undefined {
    const [latest] = this.#recent
    return latest === undefined ? undefined : this.#windows.get(latest)
  }

  /** Whether the terminal in view takes typing. With none open it is `Ended`. */
  get shell(): ShellReadiness {
    return this.#shell
  }

  /** Looks again at the terminal in view: another one is, or its shell got further. */
  checkShell(): void {
    const session = this.#options.session()
    if (!session || !isLive(session, this.#bootId)) return
    const shell = this.#shellInView(session)
    if (shell === this.#shell) return
    this.#shell = shell
    this.#options.shellChanged(shell)
  }

  /**
   * The console when it is in front, else the focused terminal window, else the console in
   * Console mode, else the window used last.
   */
  #shellInView(session: Session): ShellReadiness {
    const focused = this.#focused(this.#options.wm.engine.focusedId)
    const console = this.#options.consoleInFront() || (!focused && this.#usesConsole)
    if (console) return this.#consoleEnded ? ShellReadiness.Ended : session.console.readiness
    const term = focused ?? this.#latest()
    if (!term) return ShellReadiness.Ended
    return term.port?.io.readiness ?? ShellReadiness.Starting
  }

  /** A new boot: window numbers restart, so every boot opens Terminal 1 first. */
  newBoot(bootId: number | undefined): void {
    this.#bootId = bootId
    this.#nextId = 1
    this.#nextNumber = 1
    this.#returnedNumbers.length = 0
    this.#consoleEnded = false
    this.#shell = ShellReadiness.Starting
    const session = this.#options.session()
    void session?.console.ready.then(() => this.checkShell())
  }

  /** The console's own shell exited. */
  consoleExited(): void {
    this.#consoleEnded = true
    this.checkShell()
  }

  /** The console is the boot's first shell: it takes what was typed before it. */
  useConsole(): void {
    const session = this.#options.session()
    if (!session) return
    this.#usesConsole = true
    this.#deliver(this.#takeFirst(), (bytes) => session.writeInput(bytes))
  }

  /** Typing for the boot's first shell, while the console is where it is typed. */
  get first(): EarlyInput | undefined {
    return this.#first
  }

  /** Where typing on the console goes while it stands in for a shell with no terminal yet. */
  get consoleTyping(): InputSink | undefined {
    const first = this.#first
    if (first) return (bytes) => first.write(bytes)
    const term = this.#standIn
    if (term) return (bytes) => this.#write(term, bytes)
    return undefined
  }

  /** The console came in front or went back. In front, it types for its own shell from now on. */
  consoleMoved(): void {
    if (this.#options.consoleInFront()) this.#standIn = undefined
    this.checkShell()
  }

  /** The boot's first shell is on its way: typing on the console waits for it from here on. */
  awaitFirst(): void {
    this.#first ??= new EarlyInput()
  }

  /** No first shell is on its way any more. */
  forgetFirst(): void {
    this.#takeFirst()?.discard()
  }

  #takeFirst(): EarlyInput | undefined {
    const first = this.#first
    this.#first = undefined
    return first
  }

  #deliver(early: EarlyInput | undefined, sink: InputSink): void {
    void early?.deliver(sink).catch((error: unknown) => this.#options.report(describe(error)))
  }

  /** Opens the boot's first terminal window, which takes what was typed on the console for it. */
  openFirst(): Promise<string | null> {
    return this.#open(this.#first ?? new EarlyInput(), true)
  }

  /**
   * Opens a terminal window on the live boot and focuses it; `null` when it closed before its
   * terminal opened. The window is there at once and takes typing while its terminal opens.
   */
  open(): Promise<string | null> {
    return this.#open(new EarlyInput())
  }

  async #open(early: EarlyInput, first = false): Promise<string | null> {
    const session = this.#options.session()
    if (!session?.canRequestTerminal) {
      if (first) this.#first = undefined
      early.discard()
      return null
    }
    // The console keeps writing to `early` while the window takes the keyboard from it.
    const term = this.#add(early)
    if (first) this.#standFor(term)
    try {
      await this.#start(session, term)
    } catch (error) {
      this.#refused(term, describe(error), errno(error))
    }
    return term.disposed ? null : term.id
  }

  /** The window's terminal could not open. A window already closed has nothing more to say. */
  #refused(term: TerminalWindow, reason?: string, code?: unknown): void {
    if (term.disposed) return
    this.#remove(term)
    // The next request takes the lowest unused number. Other windows keep their titles.
    this.#returnedNumbers.push(term.number)
    this.#returnedNumbers.sort((a, b) => b - a)
    this.#options.refused(refusal(term.number, reason, code))
    const { focusedId } = this.#options.wm.engine
    if (this.#windows.size === 0 && focusedId === null) this.#options.noneOpened()
  }

  #standFor(term: TerminalWindow): void {
    this.#first = undefined
    this.#standIn = term
  }

  #add(early: EarlyInput): TerminalWindow {
    const number = this.#returnedNumbers.pop() ?? this.#nextNumber++
    const id = `${TERMINAL_ID_PREFIX}${this.#nextId++}`
    const title = `${TERMINAL_TITLE_PREFIX}${number}`
    const mount = document.createElement('div')
    mount.className = MOUNT_CLASS
    mount.dataset.terminalId = id
    const field = new EarlyField(mount, early)
    const term: TerminalWindow = {
      id,
      number,
      mount,
      early,
      field,
      view: undefined,
      port: undefined,
      disposed: false,
    }
    this.#windows.set(id, term)
    this.#recent = this.#recent.concat(id)
    this.#options.wm.addTerminal({ id, title, mount })
    this.checkShell()
    return term
  }

  /** Opens the window's view, then its terminal. A window closed meanwhile takes neither. */
  async #start(session: Session, term: TerminalWindow): Promise<void> {
    const { bootId } = session.state
    if (session.terminalOpenError) return this.#refused(term, session.terminalOpenError)
    const view = await openTerminal(term.mount, {
      resize: (cols, rows) => term.port?.io.resize(cols, rows),
      attached: () => isLive(session, bootId) && (term.port?.io.attached ?? !term.disposed),
      writeInput: (bytes) => this.#write(term, bytes),
      writeReply: (bytes) => term.port?.io.reply(bytes) ?? Promise.resolve(),
      controlChanged: (armed) => this.#options.controlChanged(armed),
      report: (error) => {
        if (!term.disposed) term.view?.notice(describe(error))
      },
    })
    if (term.disposed) {
      view.dispose()
      return
    }
    term.view = view
    term.field?.handTo(view)
    term.field = undefined
    const port = await session.openExtraTerminal(geometryOf(view), {
      output: view.write,
      cancelled: () => term.disposed,
      onExited: () => this.exited(term.id),
      onFailed: (message, startup) => {
        if (startup) this.#refused(term, message, startup.errno)
        else if (!term.disposed) view.notice(message)
      },
    })
    if (term.disposed) {
      if (port) port.io.output = undefined
      await port?.close()
      return
    }
    if (!port) {
      if (!session.canRequestTerminal || session.state.bootId !== bootId) return this.#remove(term)
      this.#refused(term, session.terminalOpenError)
      return
    }
    term.port = port
    const { cols, rows } = geometryOf(view)
    port.io.resize(cols, rows)
    term.early
      .deliver((bytes) => port.io.send(bytes))
      .catch((error: unknown) => view.notice(describe(error)))
    void port.io.ready.then(() => this.checkShell())
    this.checkShell()
  }

  #write(term: TerminalWindow, bytes: Uint8Array): Promise<void> {
    return term.port?.io.send(bytes) ?? term.early.write(bytes)
  }

  /** The user closed the window: hang up its terminal, then remove it. */
  async close(id: string): Promise<void> {
    const term = this.#windows.get(id)
    if (!term) return
    this.#retire(term)
    await term.port?.close()
    this.#dispose(term)
  }

  /** The shell in the window exited: only that window closes. */
  exited(id: string): void {
    const term = this.#windows.get(id)
    if (term) this.#remove(term)
  }

  /** The session is stopping: every terminal window goes with it, and what was typed for them. */
  disposeWindows(): void {
    this.#bootId = undefined
    for (const term of Array.from(this.#windows.values())) this.#remove(term)
  }

  #remove(term: TerminalWindow): void {
    this.#retire(term)
    this.#dispose(term)
  }

  #retire(term: TerminalWindow): void {
    term.disposed = true
    if (this.#standIn === term) this.#standIn = undefined
    term.early.discard()
    if (term.port) term.port.io.output = undefined
    this.#windows.delete(term.id)
    this.#recent = this.#recent.filter((other) => other !== term.id)
    this.#options.wm.removeWindow(term.id, term.mount)
    this.checkShell()
  }

  #dispose(term: TerminalWindow): void {
    term.view?.dispose()
    term.mount.remove()
  }
}

function geometryOf(view: View): { readonly cols: number; readonly rows: number } {
  const { columns, rows } = view.geometry()
  return { cols: columns, rows }
}
