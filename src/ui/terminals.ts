import { earlyFetch } from '../early/downloads'
import { errno } from '../session/disk'
import type {
  ExtraTerminalCallbacks,
  FirstShellPort,
  ManagedTerminalPort,
  MirroredTerminalOffer,
  MirrorSet,
  Session,
  ShellFailure,
} from '../session/session'
import { ShellReadiness, type ShellSignal } from '../session/shell-startup'
import { Phase } from '../session/state'
import { describe, sentences } from '../session/storage'
import { WasiErrno } from '../session/terminal-io'
import { TerminalStyles } from '../terminal/appearance'
import {
  openTerminal,
  prepareTerminal,
  type PreparedTerminal,
  type View,
} from '../terminal/terminal'
import { MAIN_OUTPUT } from '../wm'
import {
  adoptMount,
  stage,
  terminalMount,
  TerminalTransfers,
  type TerminalClient,
} from './terminal-transfer'
import type { KeyTarget } from './accessory'
import { EarlyField } from './early-field'
import { EarlyInput, type InputSink } from './early-input'
import { focusReplayed } from './replay-focus'
import type { ShellWm } from './shell/wm'

const TERMINAL_ID_PREFIX = 'terminal-'
const TERMINAL_TITLE_PREFIX = 'Terminal '
/** The window of the shell that init starts. */
export const FIRST_TERMINAL_TITLE = `${TERMINAL_TITLE_PREFIX}1`

const SHELL_FAILED = 'The shell could not start.'
const RELOAD_ADVICE = `${SHELL_FAILED} The site did not send a file it needs. Reload the page.`

type MissingFile = NonNullable<ShellFailure['file']>

/** Advice for a file whose download prevented the shell from starting. */
const UNREACHABLE = 'unreachable'
function downloadAdvice(file: MissingFile) {
  if (file.reason === UNREACHABLE) return `${SHELL_FAILED} Check your connection and try again.`
  return RELOAD_ADVICE
}

const MEMORY_ADVICE = `${SHELL_FAILED} There is not enough memory. Close other tabs and try again.`
const BUSY = `${SHELL_FAILED} Too many programs are running.`

/** Why Console mode has no shell: init could not start it. Its Retry starts the system again. */
export function consoleFailed({ error, errno: code, file }: ShellFailure): string {
  if (file) return downloadAdvice(file)
  if (code === WasiErrno.ENOMEM) return MEMORY_ADVICE
  if (code === WasiErrno.EAGAIN) return `${BUSY} Try again.`
  return sentences(SHELL_FAILED, error)
}

function refusal(number: number, reason?: string, code?: unknown): string {
  if (code === WasiErrno.ENOSPC) return 'Too many terminals are open. Close one to open another.'
  if (code === WasiErrno.ENOMEM || code === WasiErrno.EAGAIN) {
    return "There's no room for another terminal. Close a terminal, app or running program and try again."
  }
  return sentences(`${TERMINAL_TITLE_PREFIX}${number} could not open.`, reason)
}

/**
 * Only local windows have an early queue. A mirror takes input once its own replay completes.
 */
interface TerminalWindow extends TerminalClient {
  readonly title: string
  readonly number?: number
  readonly early?: EarlyInput
  readonly offer?: MirroredTerminalOffer
  /** The boot's first shell, which init starts for this window. */
  readonly first?: FirstShellPort
  /** Its terminal, if that was made ahead and has no view yet. */
  prepared?: PreparedTerminal
  port?: Pick<ManagedTerminalPort, 'io' | 'close'>
  reply?: InputSink
  readonly bootId: number | undefined
}

export interface ConsoleOptions {
  readonly styles?: TerminalStyles
  /** Presentation admits new input. Parser replies and already accepted typing are independent. */
  readonly inputEnabled?: () => boolean
  readonly session: () => Session | undefined
  /** Where typing on the console goes until its shell is on its way. */
  readonly early: () => InputSink | undefined
  readonly mirror: () => ShellSignal | undefined
  readonly controlChanged: (armed: boolean) => void
  /** Reports a failure to the page, independently of guest output. */
  readonly report: (message: string) => void
  /** Ends the terminal's downloads. */
  readonly signal?: AbortSignal
}

export interface TerminalsOptions extends Omit<ConsoleOptions, 'early' | 'mirror' | 'signal'> {
  /** Console mode's terminal, which takes the boot's first shell. In Desktop mode a window does. */
  readonly console?: View
  /** The stage: `console`, or the system's messages while no terminal is there. */
  readonly consoleMount: HTMLElement
  readonly binding: () => AbortSignal | undefined
  readonly hasPrompt: () => boolean
  readonly document: Document
  readonly wm: ShellWm
  /** What the console took before this boot's first shell had a terminal. */
  readonly first?: EarlyInput
  /** Whether the stage is what the user is looking at. */
  readonly consoleInFront: () => boolean
  /** `Terminals.shell` changed; a boot starts at `Starting`. */
  readonly shellChanged: (readiness: ShellReadiness) => void
  /** A terminal window could not open and is gone. */
  readonly refused: (message: string) => void
  /** A shell could not start because a download failed: tells the user what to do about it. */
  readonly downloadFailed: (advice: string) => void
}

function isLive(session: Session, bootId: number | undefined): boolean {
  const { state } = session
  return state.phase === Phase.Ready && !state.closing && state.bootId === bootId
}

/** Opens the `/dev/console` view in `mount` before any session exists. */
export async function openConsole(mount: HTMLElement, options: ConsoleOptions): Promise<View> {
  const listeners = new AbortController()
  const { signal } = listeners
  const live = () => (signal.aborted ? undefined : options.session())
  const target = () => {
    if (signal.aborted) return
    const session = live()
    if (session?.state.phase !== Phase.Following) return options
    const mirror = options.mirror()
    if (mirror?.readiness === ShellReadiness.Ready && session.mirrors?.console === mirror)
      return mirror
  }
  const inputEnabled = () => Boolean(target()) && (options.inputEnabled?.() ?? true)
  const attached = () => {
    const session = live()
    if (session?.state.phase === Phase.Following) return Boolean(target())
    return (
      !signal.aborted &&
      (Boolean(options.early()) || (session?.state.phase === Phase.Ready && session.attached))
    )
  }
  const own: InputSink = (bytes) => live()?.writeInput(bytes) ?? Promise.resolve()
  const writeInput: InputSink = (bytes) => {
    const source = target()
    if (!source) return Promise.resolve()
    const sink = source === options ? (options.early() ?? own) : own
    return sink(bytes).catch((error: unknown) => {
      if (source === target()) throw error
    })
  }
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
      signal: options.signal,
      request: earlyFetch,
      inputEnabled,
      resize: (cols, rows) => live()?.resize(cols, rows),
      attached,
      canReply: () => live()?.state.phase !== Phase.Following && Boolean(live()?.attached),
      writeInput,
      writeReply: (bytes) => live()?.writeReply(bytes) ?? Promise.resolve(),
      controlChanged: (armed) => {
        if (!signal.aborted && (!armed || inputEnabled())) options.controlChanged(armed)
      },
      report: (error) => {
        if (!signal.aborted) options.report(describe(error))
      },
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
 * The terminal windows of the current boot: opening them on a live boot, closing them, and their
 * focus order. In Console mode also `/dev/console`, whose one view is never a window.
 */
export class Terminals {
  readonly console?: View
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
  #mirrors?: MirrorSet
  #selected?: View
  #consoleTarget?: KeyTarget
  #replayFocus?: AbortController
  #first: EarlyInput | undefined
  /** Takes the keyboard on Desktop mode's stage until the first window does. */
  #stage: EarlyField | undefined
  /** The next terminal of this document, made ahead of its window. */
  #prepared: PreparedTerminal | undefined
  #closed = false
  /** The console's shell exited this boot. */
  #consoleEnded = false
  #shell: ShellReadiness = ShellReadiness.Starting

  constructor(options: TerminalsOptions) {
    this.console = options.console
    this.transfers = new TerminalTransfers(options.wm, this.#windows, (id) => {
      const term = this.#windows.get(id)
      return this.#admitted() && Boolean(term && (!term.offer || this.#readyMirror(term)))
    })
    this.#options = options
    this.#first = options.first
  }

  /** Retain the opened terminals and their output sinks while no presentation owns input. */
  setInputEnabled(enabled: boolean): void {
    if (!enabled) this.#replayFocus?.abort()
    this.#inputEnabled = enabled
    this.console?.setInputEnabled(enabled)
    if (!enabled) this.#stage?.retireInput()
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
    const eligible = !term.offer || this.#mirrorInput(term)
    if (takeFocus && !term.placeholder && this.#admitted() && eligible) input?.focus()
    this.#recent = [id].concat(this.#recent.filter((other) => other !== id))
    return true
  }

  /** An automatic selection change must leave prompts and outside editors alone. */
  canFocus(doc = this.#options.document, explicit = false): boolean {
    if (!this.#admitted() || this.#options.hasPrompt()) return false
    if (explicit) return true
    const active = doc.activeElement
    if (!active || active === doc.body || this.#options.consoleMount.contains(active)) return true
    for (const term of this.#windows.values()) {
      if (term.mount.contains(active)) return true
    }
    return false
  }

  restoreMirrorFocus(): void {
    this.#replayFocus?.abort()
    if (this.#options.session()?.state.phase !== Phase.Following || !this.canFocus()) return
    this.checkShell()
    this.keyTarget(this.#options.wm.engine.focusedId)?.focus()
  }

  bindBackdrop(stage: HTMLElement, signal: AbortSignal): void {
    this.#options.styles?.bindBackdrop(stage, signal)
  }

  /** The focused terminal window's view, else the one's used last, else the console. */
  visible(focusedId: string | null): View | undefined {
    return this.#windowInView(focusedId)?.view ?? this.console
  }

  /** Where the touch keys go: like `visible`, but a window still opening takes them itself. */
  keyTarget(focusedId: string | null): KeyTarget | undefined {
    const following = this.#options.session()?.state.phase === Phase.Following
    if (following && !this.#admitted()) return
    if (this.#options.consoleInFront()) {
      if (!following) return this.console ?? this.#stage
      if (
        this.mirrorConsole?.readiness === ShellReadiness.Ready &&
        !this.#options.consoleMount.inert
      )
        return this.#consoleTarget
      return
    }
    const term = following ? this.#focused(focusedId) : this.#windowInView(focusedId)
    if (following && (!term || !this.#mirrorInput(term))) return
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

  /** Startup state of the shell in view. With no terminal open it is `Ended`. */
  get shell(): ShellReadiness {
    return this.#shell
  }

  /** Looks again at the terminal in view: another one is, or its shell got further. */
  checkShell(): void {
    const session = this.#options.session()
    if (!session) return
    const following = session.state.phase === Phase.Following
    if (!following && !isLive(session, this.#bootId)) return
    const shell = following ? this.#mirrorReadiness() : this.#shellInView(session)
    if (shell === this.#shell) return
    this.#shell = shell
    this.#options.shellChanged(shell)
  }

  /**
   * The console when it is in front, else the focused terminal window, else the console if there is
   * one, else the window used last.
   */
  #shellInView(session: Session): ShellReadiness {
    const focused = this.#focused(this.#options.wm.engine.focusedId)
    if (this.console && (!focused || this.#options.consoleInFront()))
      return this.#consoleEnded ? ShellReadiness.Ended : session.console.readiness
    const term = focused ?? this.#latest()
    if (!term) return ShellReadiness.Ended
    return term.port?.io.readiness ?? ShellReadiness.Starting
  }

  get mirrorConsole(): ShellSignal | undefined {
    const signal = this.#mirrors?.console
    if (
      signal &&
      signal === this.#options.session()?.mirrors?.console &&
      this.#options.consoleInFront()
    )
      return signal
  }

  #mirrorReadiness(): ShellReadiness {
    const signal = this.mirrorConsole
    const focus = this.#options.consoleInFront()
      ? undefined
      : this.#focused(this.#options.wm.engine.focusedId)
    const view = signal ? this.console : focus?.view
    if (this.#selected !== view) {
      this.#replayFocus?.abort()
      this.#selected?.keys.reset()
      this.#selected = view
    }
    if (signal) return signal.readiness
    if (!focus || !this.#currentMirror(focus)) return ShellReadiness.Ended
    return focus.port?.io.readiness ?? ShellReadiness.Starting
  }

  #currentMirror(term: TerminalWindow): boolean {
    const session = this.#options.session()
    if (!term.offer || session?.state.phase !== Phase.Following) return false
    return this.#owns(term) && Boolean(session.mirrors?.extras.includes(term.offer))
  }

  #readyMirror(term: TerminalWindow): boolean {
    return this.#currentMirror(term) && term.port?.io.readiness === ShellReadiness.Ready
  }

  #mirrorInput(term: TerminalWindow): boolean {
    return (
      this.#readyMirror(term) &&
      this.#options.wm.engine.focusedId === term.id &&
      !this.#options.consoleInFront()
    )
  }

  /** The snapshot is authoritative, even when the phase and share IDs have not changed. */
  follow(mirrors: MirrorSet | undefined): void {
    this.forgetFirst()
    const { wm } = this.#options
    const prior = this.#mirrors
    this.#mirrors = mirrors
    if (!prior || prior.console !== mirrors?.console) this.#bindConsole(mirrors?.console)
    wm.setConsoleAvailable(Boolean(mirrors?.console))
    const pending = new Set(mirrors?.extras)
    for (const term of this.#windows.values()) {
      if (!term.offer || !pending.delete(term.offer)) this.#remove(term)
    }
    let focus = !this.#windows.size && !mirrors?.console
    for (const offer of pending) {
      const term = this.#add(
        { offer, title: offer.title },
        MAIN_OUTPUT,
        this.#options.document,
        focus,
      )
      focus = false
      void this.#start(this.#options.session()!, term).catch((error: unknown) => {
        if (!this.#currentMirror(term)) return
        offer.close()
        this.#remove(term)
        this.#options.report(describe(error))
      })
    }
    wm.engine.frame.flush()
    this.checkShell()
  }

  #releaseConsole(console: View): void {
    this.#replayFocus?.abort()
    this.#consoleTarget = undefined
    // Promotion reuses the same field. Firefox can defer a blur until after
    // the new boot focuses it, leaving the first command addressed to the body.
    this.#retireEdits(console, this.#options.session()?.state.phase === Phase.Booting)
  }

  #retireEdits(view: View, keepIdleFocus = false): void {
    view.setInputEnabled(false, { keepIdleFocus })
    if (this.#inputEnabled) view.setInputEnabled(true)
  }

  #bindConsole(signal?: ShellSignal): void {
    const { console } = this
    if (!console) return
    this.#releaseConsole(console)
    const { consoleMount } = this.#options
    consoleMount.inert = true
    if (!signal) return
    const target = {
      mount: consoleMount,
      grant: signal,
      focus: console.focus,
      keys: console.keys,
    }
    this.#consoleTarget = target
    void signal.ready.then(() => {
      const current = () =>
        this.#consoleTarget === target &&
        this.#options.session()?.state.phase === Phase.Following &&
        this.#options.session()?.mirrors?.console === signal
      if (!current()) return
      consoleMount.inert = signal.readiness !== ShellReadiness.Ready
      this.checkShell()
      const shown = () =>
        current() && this.mirrorConsole === signal && signal.readiness === ShellReadiness.Ready
      this.#focusReplayed(consoleMount, shown, console.focus)
    })
  }

  /** The page owns replay even without a presentation. Only an active binding may focus. */
  #focusReplayed(mount: HTMLElement, current: () => boolean, focus: () => void): void {
    const { binding, wm } = this.#options
    const active = binding()
    if (!active || active.aborted || !current() || !this.canFocus()) return
    const { layers } = wm.engine
    const eligible = () =>
      active === binding() &&
      !active.aborted &&
      current() &&
      this.canFocus() &&
      !layers.length &&
      wm.engine.layers === layers
    this.#replayFocus?.abort()
    this.#replayFocus = new AbortController()
    focusReplayed(mount, active, eligible, focus, this.#replayFocus)
  }

  leaveFollowing(): void {
    this.#mirrors = undefined
    this.#selected = undefined
    if (this.console) this.#releaseConsole(this.console)
    this.#options.consoleMount.inert = false
    this.disposeWindows()
    this.#options.wm.setConsoleAvailable(true)
  }

  /** A new boot: window numbers restart, so every boot opens Terminal 1 first. */
  newBoot(bootId: number | undefined): void {
    this.#bootId = bootId
    this.#nextId = 1
    this.#nextNumber = 1
    this.#returnedNumbers.length = 0
    this.#consoleEnded = false
    this.#shell = ShellReadiness.Starting
    if (!this.console) return
    void this.#options.session()?.console.ready.then(() => {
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
    this.#deliver(this.#takeFirst(), (bytes) => session.writeInput(bytes))
  }

  /** Typing on the stage for the boot's first shell, until that has a terminal. */
  get first(): EarlyInput | undefined {
    return this.#first
  }

  /** The boot's first shell is on its way: typing on the stage waits for it from here on. */
  awaitFirst(): void {
    if (this.#first) return
    const first = new EarlyInput()
    this.#first = first
    if (this.console) return
    this.#stage = new EarlyField(this.#options.consoleMount, first, () => this.#admitted())
  }

  /** No first shell is on its way any more. */
  forgetFirst(): void {
    this.#stage?.remove()
    this.#stage = undefined
    this.#takeFirst()?.discard()
  }

  /** Focuses what types on the stage, if anything does. */
  focusStage(): void {
    const target = this.console ?? this.#stage
    target?.focus()
  }

  /**
   * Makes a terminal out of sight for the next window. A shell starts with the size of its window's
   * terminal, and setting up the graphics for the first one takes a while.
   */
  async prepare(signal?: AbortSignal): Promise<void> {
    const { styles = new TerminalStyles(), wm } = this.#options
    const mount = stage(wm.outputs.main)
    try {
      this.#prepared = await prepareTerminal(mount, styles, signal, earlyFetch)
    } catch (error) {
      mount.remove()
      throw error
    }
    if (this.#closed) this.discardPrepared()
  }

  /** The system stopped before a window took the terminal made for it. */
  discardPrepared(): void {
    discard(this.#takePrepared())
  }

  #takePrepared(): PreparedTerminal | undefined {
    const prepared = this.#prepared
    this.#prepared = undefined
    return prepared
  }

  #takeFirst(): EarlyInput | undefined {
    const first = this.#first
    this.#first = undefined
    return first
  }

  #deliver(early: EarlyInput | undefined, sink: InputSink): void {
    void early?.deliver(sink).catch((error: unknown) => this.#options.report(describe(error)))
  }

  /** Opens the window of the shell that init starts. It takes what was typed on the stage for it. */
  openFirst(): Promise<string | null> {
    const first = this.#options.session()?.firstShell
    if (first) return this.#open(this.#first ?? new EarlyInput(), first)
    this.forgetFirst()
    return Promise.resolve(null)
  }

  /**
   * Opens a terminal window on the live boot and focuses it; `null` when it closed before its
   * terminal opened. The window is there at once and takes typing while its terminal opens.
   */
  open(output = MAIN_OUTPUT): Promise<string | null> {
    return this.#open(new EarlyInput(), undefined, output)
  }

  async #open(
    early: EarlyInput,
    first?: FirstShellPort,
    output = MAIN_OUTPUT,
  ): Promise<string | null> {
    const session = this.#options.session()
    if (!session?.canRequestTerminal || !isLive(session, this.#bootId)) {
      if (first) this.forgetFirst()
      early.discard()
      return null
    }
    const doc = this.#document(output)
    if (!doc) return null
    const number = this.#returnedNumbers.pop() ?? this.#nextNumber++
    const title = `${TERMINAL_TITLE_PREFIX}${number}`
    const term = this.#add({ early, number, title, first }, output, doc, true)
    if (first) this.#handStage(term)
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
  #refused(term: TerminalWindow, reason?: string, code?: unknown, file?: MissingFile): void {
    if (!this.#owns(term) || term.number === undefined) return
    this.#remove(term)
    // The next request takes the lowest unused number. Other windows keep their titles.
    this.#returnedNumbers.push(term.number)
    this.#returnedNumbers.sort((a, b) => b - a)
    if (file) this.#options.downloadFailed(downloadAdvice(file))
    else this.#options.refused(refusal(term.number, reason, code))
  }

  /** The window is on the page: it takes what the stage holds, and the keyboard if that had it. */
  #handStage(term: TerminalWindow): void {
    const stage = this.#stage
    this.#stage = undefined
    this.#first = undefined
    if (term.field) stage?.handTo(term.field)
    else stage?.remove()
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

  #add(
    source: Pick<TerminalWindow, 'title' | 'early' | 'number' | 'offer' | 'first'>,
    output: string,
    doc: Document,
    focus: boolean,
  ): TerminalWindow {
    const id = `${TERMINAL_ID_PREFIX}${this.#nextId++}`
    const prepared = doc === this.#options.document ? this.#takePrepared() : undefined
    const mount = prepared ? adoptMount(prepared.mount, id) : terminalMount(doc, id)
    const term: TerminalWindow = {
      ...source,
      id,
      mount,
      prepared,
      field: undefined,
      view: undefined,
      bootId: this.#bootId,
    }
    if (source.offer) mount.inert = true
    if (source.early) {
      term.field = new EarlyField(
        mount,
        source.early,
        () => this.#admitted() && !term.placeholder,
        () => this.#acceptsEdit(term),
      )
    }
    this.#windows.set(id, term)
    this.#recent = this.#recent.concat(id)
    this.#options.wm.addTerminal({ id, title: term.title, mount, output, focus })
    this.checkShell()
    return term
  }

  /** Opens the window's view, then its terminal. A window closed meanwhile takes neither. */
  async #start(session: Session, term: TerminalWindow): Promise<void> {
    const current = () =>
      term.offer ? this.#currentMirror(term) : this.#owns(term) && isLive(session, term.bootId)
    const attached = () =>
      term.offer ? this.#mirrorInput(term) : current() && (term.port?.io.attached ?? true)
    if (!current()) return this.#remove(term)
    // Init has already opened the first terminal, so it needs no connection to init any more.
    if (!term.offer && !term.first && session.terminalOpenError)
      return this.#refused(term, session.terminalOpenError)
    const { prepared } = term
    term.prepared = undefined
    const view = await openTerminal(term.mount, {
      styles: this.#options.styles,
      request: earlyFetch,
      prepared,
      inputEnabled: () => this.#admitted() && (term.offer ? this.#mirrorInput(term) : current()),
      acceptsEdit: () => this.#acceptsEdit(term),
      resize: (cols, rows) => {
        if (current()) term.port?.io.resize(cols, rows)
      },
      attached,
      canReply: () => this.#owns(term) && Boolean(term.reply),
      writeInput: (bytes) => this.#write(term, bytes),
      writeReply: (bytes) => term.reply?.(bytes) ?? Promise.resolve(),
      controlChanged: (armed) => {
        if (current() && this.#admitted() && term.mount.ownerDocument === this.#options.document)
          this.#options.controlChanged(armed)
      },
      report: (error) => {
        if (current()) this.#options.report(describe(error))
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
    // A window that opens out of sight has no picture yet, and starts no GPU for one.
    this.transfers.releaseHidden(term)
    this.transfers.changed()
    if (!current()) return this.#remove(term)
    if (term.offer) {
      // A late composition commit can land in a replacement field without a new start.
      this.#retireEdits(view)
      const port = term.offer.open(geometryOf(view), view.write)
      if (!port) return this.#remove(term)
      term.port = port
      void port.io.ready.then(() => {
        if (!current()) return
        term.mount.inert = port.io.readiness !== ShellReadiness.Ready
        this.transfers.changed()
        this.checkShell()
        const shown = () => this.#selected === view && this.#mirrorInput(term)
        this.#focusReplayed(term.mount, shown, view.focus)
      })
      return this.checkShell()
    }
    await this.#openLocal(session, term, view, current)
  }

  async #openLocal(
    session: Session,
    term: TerminalWindow,
    view: View,
    current: () => boolean,
  ): Promise<void> {
    const callbacks: ExtraTerminalCallbacks = {
      title: term.title,
      bindReply: (reply) => {
        if (this.#owns(term)) term.reply = reply
      },
      output: (bytes) => (this.#owns(term) ? view.write(bytes) : undefined),
      cancelled: () => !current(),
      onExited: () => this.#remove(term),
      onFailed: (message, startup) => {
        if (!current()) return
        if (startup) this.#refused(term, message, startup.errno, startup.file)
        else this.#options.report(message)
      },
    }
    const port = term.first
      ? await term.first.open(geometryOf(view), callbacks)
      : await session.openExtraTerminal(geometryOf(view), callbacks)
    if (!current()) {
      this.#remove(term)
      if (port) port.io.output = undefined
      await port?.close()
      return
    }
    if (!port) {
      if (term.first || !session.canRequestTerminal) return this.#remove(term)
      this.#refused(term, session.terminalOpenError)
      return
    }
    term.port = port
    const { cols, rows } = geometryOf(view)
    port.io.resize(cols, rows)
    void term.early
      ?.deliver((bytes) => port.io.send(bytes))
      .catch((error: unknown) => {
        if (current()) this.#options.report(describe(error))
      })
    void port.io.ready.then(() => {
      if (current()) this.checkShell()
    })
    this.checkShell()
  }

  #write(term: TerminalWindow, bytes: Uint8Array): Promise<void> {
    if (!this.#owns(term)) return Promise.resolve()
    if (term.offer && (!this.#admitted() || !this.#mirrorInput(term))) return Promise.resolve()
    return term.port?.io.send(bytes) ?? term.early?.write(bytes) ?? Promise.resolve()
  }

  /** The user closed the window: hang up its terminal, then remove it. */
  async close(id: string): Promise<void> {
    const term = this.#windows.get(id)
    if (!term || !this.#retire(term)) return
    try {
      if (!term.port) term.offer?.close()
      await term.port?.close()
    } finally {
      this.#dispose(term)
    }
  }

  /** The session is stopping: every terminal window goes with it, and what was typed for them. */
  disposeWindows(): void {
    this.#replayFocus?.abort()
    this.#bootId = undefined
    for (const term of Array.from(this.#windows.values())) this.#remove(term)
  }

  /** The page is closing. */
  dispose(): void {
    this.forgetFirst()
    this.disposeWindows()
    this.#closed = true
    this.discardPrepared()
    this.console?.dispose()
  }

  #remove(term: TerminalWindow): void {
    if (!this.#retire(term)) return
    if (term.offer && term.port) {
      void term.port.close().then(() => this.#dispose(term))
      return
    }
    this.#dispose(term)
  }

  #retire(term: TerminalWindow): boolean {
    if (this.#windows.get(term.id) !== term) return false
    // Release Ctrl while this window owns the row. Its asynchronous close may outlive the boot.
    term.view?.keys.reset()
    if (this.#windows.get(term.id) !== term) return false
    this.#windows.delete(term.id)
    this.transfers.cancelRelease(term)
    term.move?.owner.abort()
    term.field?.remove()
    term.reply = undefined
    term.early?.discard()
    if (term.offer) {
      term.view?.setInputEnabled(false)
      term.mount.inert = true
    }
    if (term.port) term.port.io.output = undefined
    else void term.first?.close()
    this.#recent = this.#recent.filter((other) => other !== term.id)
    this.#options.wm.removeWindow(term.id, term.mount)
    this.checkShell()
    return true
  }

  #dispose(term: TerminalWindow): void {
    term.view?.dispose()
    term.prepared?.terminal.dispose()
    term.mount.remove()
  }
}

function discard(prepared: PreparedTerminal | undefined): void {
  prepared?.terminal.dispose()
  prepared?.mount.remove()
}

function geometryOf(view: View): { readonly cols: number; readonly rows: number } {
  const { columns, rows } = view.geometry()
  return { cols: columns, rows }
}
