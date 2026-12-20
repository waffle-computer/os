import { errno } from '../session/disk'
import type { ManagedTerminalPort, Session } from '../session/session'
import { ShellReadiness } from '../session/shell-startup'
import { Phase } from '../session/state'
import { describe, sentences } from '../session/storage'
import { WasiErrno } from '../session/terminal-io'
import type { TerminalStyles } from '../terminal/appearance'
import { openTerminal, type View } from '../terminal/terminal'
import { MAIN_OUTPUT } from '../wm'
import { terminalMount, TerminalTransfers, type TerminalClient } from './terminal-transfer'
import type { KeyTarget } from './accessory'
import { EarlyField } from './early-field'
import { EarlyInput, type InputSink } from './early-input'
import type { ShellWm } from './shell/wm'

const TERMINAL_ID_PREFIX = 'terminal-'
const TERMINAL_TITLE_PREFIX = 'Terminal '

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
interface TerminalWindow extends TerminalClient {
  readonly number: number
  readonly early: EarlyInput
  port: ManagedTerminalPort | undefined
  readonly bootId: number | undefined
}

export interface ConsoleOptions {
  readonly styles?: TerminalStyles
  /** Presentation admits new input. Parser replies and already accepted typing are independent. */
  readonly inputEnabled?: () => boolean
  readonly session: () => Session | undefined
  /** Where typing on the console goes while it stands in for a shell with no terminal yet. */
  readonly standIn: () => InputSink | undefined
  readonly controlChanged: (armed: boolean) => void
}

export interface TerminalsOptions extends Omit<ConsoleOptions, 'standIn'> {
  readonly document: Document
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
  const inputEnabled = () => !signal.aborted && (options.inputEnabled?.() ?? true)
  const live = () => (signal.aborted ? undefined : options.session())
  const attached = () => live()?.state.phase === Phase.Ready && Boolean(live()?.attached)
  const own: InputSink = (bytes) => live()?.writeInput(bytes) ?? Promise.resolve()
  let view: View | undefined
  try {
    // Padding presses must not blur the input while the console is opening.
    mount.addEventListener(
      'mousedown',
      (event) => {
        if (event.target === mount && (view?.inputEnabled() ?? inputEnabled()))
          event.preventDefault()
      },
      { signal },
    )
    const console = await openTerminal(mount, {
      styles: options.styles,
      inputEnabled,
      resize: (cols, rows) => live()?.resize(cols, rows),
      attached: () => !signal.aborted && (Boolean(options.standIn()) || attached()),
      writeInput: (bytes) => (options.standIn() ?? own)(bytes),
      writeReply: (bytes) => live()?.writeReply(bytes) ?? Promise.resolve(),
      controlChanged: (armed) => {
        if (inputEnabled()) options.controlChanged(armed)
      },
      report: (error) => view?.notice(describe(error)),
    })
    view = console
    mount.addEventListener(
      'click',
      (event) => {
        if (event.target === mount && console.inputEnabled()) console.focus()
      },
      { signal },
    )
    return {
      ...console,
      dispose() {
        if (signal.aborted) return
        listeners.abort()
        view = undefined
        console.dispose()
      },
    }
  } catch (error) {
    listeners.abort()
    view?.dispose()
    throw error
  }
}

/**
 * `/dev/console` (one Ghostty view that is never a window) and the terminal windows of the
 * current boot: opening them on a live boot, closing them, and their focus order.
 */
export class Terminals {
  readonly console: View
  readonly transfers: TerminalTransfers
  readonly #options: TerminalsOptions
  readonly #windows = new Map<string, TerminalWindow>()
  /** Terminal windows, most recently focused first. */
  #recent: readonly string[] = []
  #inputEnabled = true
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
    this.transfers = new TerminalTransfers(options.wm, this.#windows, () => this.#admitted())
    this.#options = options
    this.#first = options.first
  }

  /** Retain the opened terminals and their output sinks while no presentation owns input. */
  setInputEnabled(enabled: boolean): void {
    this.#inputEnabled = enabled
    this.console.setInputEnabled(enabled)
    for (const term of this.#windows.values()) {
      if (!enabled) term.field?.retireInput()
      term.view?.setInputEnabled(enabled)
    }
  }

  #admitted(): boolean {
    return this.#inputEnabled && (this.#options.inputEnabled?.() ?? true)
  }

  has(id: string): boolean {
    return this.#windows.has(id)
  }

  /** Focuses the terminal window `id`; returns false when `id` is not a terminal window. */
  focus(id: string, takeFocus = true): boolean {
    const term = this.#windows.get(id)
    if (!term) return false
    const input = term.view ?? term.field
    if (takeFocus && !term.placeholder && this.#admitted()) input?.focus()
    this.#recent = [id].concat(this.#recent.filter((other) => other !== id))
    return true
  }

  bindBackdrop(stage: HTMLElement, signal: AbortSignal): void {
    this.#options.styles?.bindBackdrop(stage, signal)
  }

  /** The focused terminal window's view, else the most recently focused one's, else the console. */
  visible(focusedId: string | null): View {
    return this.#windowInView(focusedId)?.view ?? this.console
  }

  /** Where the touch keys go: like `visible`, but a window still opening takes them itself. */
  keyTarget(focusedId: string | null): KeyTarget | undefined {
    const term = this.#windowInView(focusedId)
    if (
      term &&
      (term.move || term.placeholder || term.mount.ownerDocument !== this.#options.document)
    )
      return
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
    void session?.console.ready.then(() => {
      if (this.#bootId === bootId) this.checkShell()
    })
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
  open(output = MAIN_OUTPUT): Promise<string | null> {
    return this.#open(new EarlyInput(), false, output)
  }

  async #open(early: EarlyInput, first = false, output = MAIN_OUTPUT): Promise<string | null> {
    const session = this.#options.session()
    if (!session?.canRequestTerminal || !isLive(session, this.#bootId)) {
      if (first) this.#first = undefined
      early.discard()
      return null
    }
    // The console keeps writing to `early` while the window takes the keyboard from it.
    const doc = this.#document(output)
    if (!doc) return null
    const term = this.#add(early, output, doc)
    if (first) this.#standFor(term)
    try {
      await this.#start(session, term)
    } catch (error) {
      if (isLive(session, term.bootId)) this.#refused(term, describe(error), errno(error))
      else this.#remove(term)
    }
    return this.#owns(term) ? term.id : null
  }

  #owns(term: TerminalWindow): boolean {
    return this.#windows.get(term.id) === term && this.#bootId === term.bootId
  }

  /** The window's terminal could not open. A window already closed has nothing more to say. */
  #refused(term: TerminalWindow, reason?: string, code?: unknown): void {
    if (!this.#owns(term)) return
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
    if (this.#owns(term)) this.#standIn = term
  }

  #document(output: string): Document | undefined {
    if (output === MAIN_OUTPUT) return this.#options.document
    const desktop = this.#options.wm.outputs.get(output)
    return desktop?.current() ? desktop.stage.ownerDocument : undefined
  }

  #acceptsEdit(term: TerminalWindow): boolean {
    // A returning window can be selected while the opener still has another shell's caret.
    const { engine, views } = this.#options.wm
    if (engine.focusedId !== term.id || views.mountOf(term.id) !== term.mount) return false
    const doc = term.mount.ownerDocument
    return doc.hasFocus() && term.mount.contains(doc.activeElement)
  }

  #add(early: EarlyInput, output: string, doc: Document): TerminalWindow {
    const number = this.#returnedNumbers.pop() ?? this.#nextNumber++
    const id = `${TERMINAL_ID_PREFIX}${this.#nextId++}`
    const title = `${TERMINAL_TITLE_PREFIX}${number}`
    const mount = terminalMount(doc, id)
    const field = new EarlyField(
      mount,
      early,
      () => this.#admitted() && !term.placeholder,
      () => this.#acceptsEdit(term),
    )
    const term: TerminalWindow = {
      id,
      number,
      mount,
      early,
      field,
      view: undefined,
      port: undefined,
      bootId: this.#bootId,
    }
    this.#windows.set(id, term)
    this.#recent = this.#recent.concat(id)
    this.#options.wm.addTerminal({ id, title, mount, output })
    this.checkShell()
    return term
  }

  /** Opens the window's view, then its terminal. A window closed meanwhile takes neither. */
  async #start(session: Session, term: TerminalWindow): Promise<void> {
    const current = () => this.#owns(term) && isLive(session, term.bootId)
    if (!current()) return this.#remove(term)
    if (session.terminalOpenError) return this.#refused(term, session.terminalOpenError)
    const view = await openTerminal(term.mount, {
      styles: this.#options.styles,
      inputEnabled: () => current() && this.#admitted(),
      acceptsEdit: () => this.#acceptsEdit(term),
      resize: (cols, rows) => {
        if (current()) term.port?.io.resize(cols, rows)
      },
      attached: () => current() && (term.port?.io.attached ?? true),
      writeInput: (bytes) => this.#write(term, bytes),
      writeReply: (bytes) => term.port?.io.reply(bytes) ?? Promise.resolve(),
      controlChanged: (armed) => {
        if (current() && this.#admitted() && term.mount.ownerDocument === this.#options.document)
          this.#options.controlChanged(armed)
      },
      report: (error) => {
        if (current()) term.view?.notice(describe(error))
      },
    })
    if (!current()) {
      view.dispose()
      return this.#remove(term)
    }
    term.view = view
    if (term.placeholder) view.retireRoute()
    term.field?.handTo(view)
    term.field = undefined
    this.transfers.recover(term)
    this.transfers.changed()
    if (!current()) return this.#remove(term)
    const port = await session.openExtraTerminal(geometryOf(view), {
      output: (bytes) => (this.#owns(term) ? view.write(bytes) : undefined),
      cancelled: () => !current(),
      onExited: () => this.#remove(term),
      onFailed: (message, startup) => {
        if (!current()) return
        if (startup) this.#refused(term, message, startup.errno)
        else view.notice(message)
      },
    })
    if (!current()) {
      this.#remove(term)
      if (port) port.io.output = undefined
      await port?.close()
      return
    }
    if (!port) {
      if (!session.canRequestTerminal) return this.#remove(term)
      this.#refused(term, session.terminalOpenError)
      return
    }
    term.port = port
    const { cols, rows } = geometryOf(view)
    port.io.resize(cols, rows)
    void term.early
      .deliver((bytes) => port.io.send(bytes))
      .catch((error: unknown) => {
        if (current()) view.notice(describe(error))
      })
    void port.io.ready.then(() => {
      if (current()) this.checkShell()
    })
    this.checkShell()
  }

  #write(term: TerminalWindow, bytes: Uint8Array): Promise<void> {
    if (!this.#owns(term)) return Promise.resolve()
    return term.port?.io.send(bytes) ?? term.early.write(bytes)
  }

  /** The user closed the window: hang up its terminal, then remove it. */
  async close(id: string): Promise<void> {
    const term = this.#windows.get(id)
    if (!term || !this.#retire(term)) return
    try {
      await term.port?.close()
    } finally {
      this.#dispose(term)
    }
  }

  /** The session is stopping: every terminal window goes with it, and what was typed for them. */
  disposeWindows(): void {
    this.#bootId = undefined
    for (const term of Array.from(this.#windows.values())) this.#remove(term)
  }

  #remove(term: TerminalWindow): void {
    if (this.#retire(term)) this.#dispose(term)
  }

  #retire(term: TerminalWindow): boolean {
    if (this.#windows.get(term.id) !== term) return false
    // Release Ctrl while this window owns the row. Its asynchronous close may outlive the boot.
    term.view?.keys.reset()
    if (this.#windows.get(term.id) !== term) return false
    this.#windows.delete(term.id)
    term.move?.owner.abort()
    term.field?.remove()
    if (this.#standIn === term) this.#standIn = undefined
    term.early.discard()
    if (term.port) term.port.io.output = undefined
    this.#recent = this.#recent.filter((other) => other !== term.id)
    this.#options.wm.removeWindow(term.id, term.mount)
    this.checkShell()
    return true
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
