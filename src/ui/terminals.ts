import { errno } from '../session/disk'
import type {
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
import type { TerminalStyles } from '../terminal/appearance'
import { openTerminal, type View } from '../terminal/terminal'
import { MAIN_OUTPUT } from '../wm'
import { terminalMount, TerminalTransfers, type TerminalClient } from './terminal-transfer'
import type { KeyTarget } from './accessory'
import { EarlyField } from './early-field'
import { EarlyInput, type InputSink } from './early-input'
import { focusReplayedConsole } from './replay-focus'
import type { ShellWm } from './shell/wm'

const TERMINAL_ID_PREFIX = 'terminal-'
const TERMINAL_TITLE_PREFIX = 'Terminal '

const SHELL_FAILED = 'The shell could not start.'
const RELOAD_ADVICE = `${SHELL_FAILED} The site did not send a file it needs. Reload the page.`

type MissingFile = NonNullable<ShellFailure['file']>

/** The first program to fork makes the runtime download more code. */
const DOWNLOAD_ADVICE: Readonly<Record<MissingFile['reason'], string>> = {
  unreachable: `${SHELL_FAILED} Check your connection and try again.`,
  refused: RELOAD_ADVICE,
  invalid: RELOAD_ADVICE,
}

const MEMORY_ADVICE = `${SHELL_FAILED} There is not enough memory. Close other tabs and try again.`
const BUSY = `${SHELL_FAILED} Too many programs are running.`

/** Why Console mode has no shell: init could not start it. Its Retry starts the system again. */
export function consoleFailed({ error, errno: code, file }: ShellFailure): string {
  if (file) return DOWNLOAD_ADVICE[file.reason]
  if (code === WasiErrno.ENOMEM) return MEMORY_ADVICE
  if (code === WasiErrno.EAGAIN) return `${BUSY} Try again.`
  return sentences(SHELL_FAILED, error)
}

/** What Desktop's console says once its shell is gone. The bar has the advice about a download. */
export function consoleEnded(failure?: ShellFailure): string {
  if (!failure) return 'Console session ended'
  if (failure.file) return SHELL_FAILED
  if (failure.errno === WasiErrno.EAGAIN) return `${BUSY} Stop one and try again.`
  return consoleFailed(failure)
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
  port?: Pick<ManagedTerminalPort, 'io' | 'close'>
  reply?: InputSink
  readonly bootId: number | undefined
}

export interface ConsoleOptions {
  readonly styles?: TerminalStyles
  /** Presentation admits new input. Parser replies and already accepted typing are independent. */
  readonly inputEnabled?: () => boolean
  readonly session: () => Session | undefined
  /** Where typing on the console goes while it stands in for a shell with no terminal yet. */
  readonly standIn: () => InputSink | undefined
  readonly mirror: () => ShellSignal | undefined
  readonly controlChanged: (armed: boolean) => void
}

export interface TerminalsOptions extends Omit<ConsoleOptions, 'standIn' | 'mirror'> {
  readonly consoleMount: HTMLElement
  readonly binding: () => AbortSignal | undefined
  readonly hasPrompt: () => boolean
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
  /** A shell could not start because a download failed: tells the user what to do about it. */
  readonly downloadFailed: (advice: string) => void
  /** The user tries again or a shell started, so `advice` no longer applies. */
  readonly adviceEnded: (advice: string) => void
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
      (Boolean(options.standIn()) || (session?.state.phase === Phase.Ready && session.attached))
    )
  }
  const own: InputSink = (bytes) => live()?.writeInput(bytes) ?? Promise.resolve()
  const writeInput: InputSink = (bytes) => {
    const source = target()
    if (!source) return Promise.resolve()
    const sink = source === options ? (options.standIn() ?? own) : own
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
      inputEnabled,
      resize: (cols, rows) => live()?.resize(cols, rows),
      attached,
      canReply: () => live()?.state.phase !== Phase.Following && Boolean(live()?.attached),
      writeInput,
      writeReply: (bytes) => live()?.writeReply(bytes) ?? Promise.resolve(),
      controlChanged: (armed) => {
        if (!signal.aborted && (!armed || inputEnabled())) options.controlChanged(armed)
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
  #mirrors?: MirrorSet
  #selected?: View
  #consoleTarget?: KeyTarget
  #replayFocus?: AbortController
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
  /** What the user was told about a failed download, until they try again. */
  #advice?: string

  constructor(console: View, options: TerminalsOptions) {
    this.console = console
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

  /** The focused terminal window's view, else the most recently focused one's, else the console. */
  visible(focusedId: string | null): View {
    return this.#windowInView(focusedId)?.view ?? this.console
  }

  /** Where the touch keys go: like `visible`, but a window still opening takes them itself. */
  keyTarget(focusedId: string | null): KeyTarget | undefined {
    const following = this.#options.session()?.state.phase === Phase.Following
    if (following && !this.#admitted()) return
    if (this.#options.consoleInFront()) {
      if (!following) return this.console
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

  /** Whether the terminal in view takes typing. With none open it is `Ended`. */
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
    if (shell === ShellReadiness.Ready) this.#endAdvice()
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
  follow(mirrors: MirrorSet | undefined, preferConsole: boolean): void {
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
    const keptConsole = mirrors?.console && prior?.console === mirrors.console
    let focus = !this.#windows.size && !keptConsole && !(preferConsole && mirrors?.console)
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

  #releaseConsole(): void {
    this.#replayFocus?.abort()
    this.#consoleTarget = undefined
    // Promotion reuses the same field. Firefox can defer a blur until after
    // the new boot focuses it, leaving the first command addressed to the body.
    this.#retireEdits(this.console, this.#options.session()?.state.phase === Phase.Booting)
  }

  #retireEdits(view: View, keepIdleFocus = false): void {
    view.setInputEnabled(false, { keepIdleFocus })
    if (this.#inputEnabled) view.setInputEnabled(true)
  }

  #bindConsole(signal?: ShellSignal): void {
    this.#releaseConsole()
    const { consoleMount } = this.#options
    consoleMount.inert = true
    if (!signal) return
    const target = {
      mount: consoleMount,
      grant: signal,
      focus: this.console.focus,
      keys: this.console.keys,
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
      // The page owns replay even without a presentation. Only an active binding may focus.
      const { binding, wm } = this.#options
      const active = binding()
      if (
        !active ||
        active.aborted ||
        !current() ||
        !this.canFocus() ||
        this.mirrorConsole !== signal ||
        consoleMount.inert
      )
        return
      const { layers } = wm.engine
      const eligible = () =>
        active === binding() &&
        !active.aborted &&
        current() &&
        this.canFocus() &&
        this.mirrorConsole === signal &&
        signal.readiness === ShellReadiness.Ready &&
        !layers.length &&
        wm.engine.layers === layers
      this.#replayFocus?.abort()
      this.#replayFocus = new AbortController()
      focusReplayedConsole(consoleMount, active, eligible, this.console.focus, this.#replayFocus)
    })
  }

  leaveFollowing(): void {
    this.#mirrors = undefined
    this.#selected = undefined
    this.#releaseConsole()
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
    this.#advice = undefined
    this.#shell = ShellReadiness.Starting
    const session = this.#options.session()
    void session?.console.ready.then(() => {
      if (this.#bootId === bootId) this.checkShell()
    })
  }

  /** Several shells can fail for the same download. The user hears of it once per try. */
  downloadFailed({ reason }: MissingFile): void {
    const advice = DOWNLOAD_ADVICE[reason]
    if (advice === this.#advice) return
    this.#advice = advice
    this.#options.downloadFailed(advice)
  }

  #endAdvice(): void {
    const advice = this.#advice
    if (advice === undefined) return
    this.#advice = undefined
    this.#options.adviceEnded(advice)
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
    this.#endAdvice()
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
    const number = this.#returnedNumbers.pop() ?? this.#nextNumber++
    const title = `${TERMINAL_TITLE_PREFIX}${number}`
    const term = this.#add({ early, number, title }, output, doc, true)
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
  #refused(term: TerminalWindow, reason?: string, code?: unknown, file?: MissingFile): void {
    if (!this.#owns(term) || term.number === undefined) return
    this.#remove(term)
    // The next request takes the lowest unused number. Other windows keep their titles.
    this.#returnedNumbers.push(term.number)
    this.#returnedNumbers.sort((a, b) => b - a)
    const { focusedId } = this.#options.wm.engine
    const alone = this.#windows.size === 0 && focusedId === null
    if (file) this.downloadFailed(file)
    else this.#options.refused(refusal(term.number, reason, code))
    if (alone) this.#options.noneOpened()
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

  #add(
    source: Pick<TerminalWindow, 'title' | 'early' | 'number' | 'offer'>,
    output: string,
    doc: Document,
    focus: boolean,
  ): TerminalWindow {
    const id = `${TERMINAL_ID_PREFIX}${this.#nextId++}`
    const mount = terminalMount(doc, id)
    const term: TerminalWindow = {
      ...source,
      id,
      mount,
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
    if (!term.offer && session.terminalOpenError)
      return this.#refused(term, session.terminalOpenError)
    const view = await openTerminal(term.mount, {
      styles: this.#options.styles,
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
        if (this.#selected === view && current()) this.restoreMirrorFocus()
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
    const port = await session.openExtraTerminal(geometryOf(view), {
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
      ?.deliver((bytes) => port.io.send(bytes))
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
    term.move?.owner.abort()
    term.field?.remove()
    if (this.#standIn === term) this.#standIn = undefined
    term.reply = undefined
    term.early?.discard()
    if (term.offer) {
      term.view?.setInputEnabled(false)
      term.mount.inert = true
    }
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
