import { earlyFetch } from '../early/downloads'
import { errno } from '../session/disk'
import type {
  ExtraTerminalCallbacks,
  FirstShellDisplay,
  FirstShellPort,
  ManagedTerminalPort,
  MirroredTerminalOffer,
  MirrorSet,
  Session,
  ShellFailure,
} from '../session/session'
import { ShellReadiness } from '../session/shell-startup'
import { describe, Phase, sentences } from '../session/state'
import { INITIAL_GRID, type TerminalGeometry } from '../session/terminal-display'
import { PromptReader } from '../session/terminals/prompt-reader'
import { WasiErrno } from '../session/terminal-io'
import { TerminalStyles } from '../terminal/appearance'
import { TerminalPicture } from '../terminal/picture'
import {
  openTerminal,
  prepareTerminal,
  type PreparedTerminal,
  type View,
} from '../terminal/terminal'
import { afterWindowExit, MAIN_OUTPUT, STAND_IN } from '../wm'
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
import { downloadAdvice } from './terminal-failure'
import { bindMirror } from './terminal-mirror'
import { focusReplayed } from './replay-focus'
import type { ShellWm } from './shell/wm'

const TERMINAL_ID_PREFIX = 'terminal-'
const TERMINAL_TITLE_PREFIX = 'Terminal '
/** The window of the shell that init starts. */
export const FIRST_TERMINAL_TITLE = `${TERMINAL_TITLE_PREFIX}1`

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
  /** Last fit accepted for this window while its local port is opening. */
  openingProposal?: TerminalGeometry
  port?: Pick<ManagedTerminalPort, 'io' | 'close'>
  reply?: InputSink
  readonly bootId: number | undefined
}

export interface TerminalsOptions {
  readonly styles?: TerminalStyles
  readonly inputEnabled?: () => boolean
  readonly session: () => Session | undefined
  readonly controlChanged: (armed: boolean) => void
  readonly report: (message: string) => void
  /** The system log takes typing until the first terminal window opens. */
  readonly consoleMount: HTMLElement
  readonly binding: () => AbortSignal | undefined
  readonly hasPrompt: () => boolean
  readonly document: Document
  readonly wm: ShellWm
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

type MissingFile = NonNullable<ShellFailure['file']>

/** The terminal windows of the current boot, their keyboard focus and transfers. */
export class Terminals {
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
  #selected?: View
  #replayFocus?: AbortController
  #first: EarlyInput | undefined
  /** Takes the keyboard on Desktop mode's stage until the first window does. */
  #stage: EarlyField | undefined
  /** The next terminal of this document, made ahead of its window. */
  #prepared: PreparedTerminal | undefined
  #reservation?: AbortSignal
  #closed = false
  #shell: ShellReadiness = ShellReadiness.Starting

  constructor(options: TerminalsOptions) {
    this.transfers = new TerminalTransfers(options.wm, this.#windows, (id) => {
      const term = this.#windows.get(id)
      return this.#admitted() && Boolean(term && (!term.offer || this.#readyMirror(term)))
    })
    this.#options = options
  }

  /** Retain the opened terminals and their output sinks while no presentation owns input. */
  setInputEnabled(enabled: boolean): void {
    if (!enabled) this.#replayFocus?.abort()
    this.#inputEnabled = enabled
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

  origin(io: ManagedTerminalPort['io']): string | undefined {
    for (const term of this.#windows.values()) {
      if (!term.offer && term.port?.io === io && this.#owns(term)) return term.id
    }
  }

  title(id: string) {
    const number = this.#windows.get(id)?.number
    return number === undefined ? undefined : TERMINAL_TITLE_PREFIX + number
  }

  /** Focuses the terminal window `id`; returns false when `id` is not a terminal window. */
  focus(id: string, takeFocus = true): boolean {
    const term = this.#windows.get(id)
    if (!term) return false
    if (takeFocus && !term.placeholder && this.#admitted()) {
      const input = term.offer ? this.#mirrorTarget(term) : (term.field ?? term.view)
      input?.focus()
    }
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
    if (this.#options.session()?.state.phase !== Phase.Following) return
    this.checkShell()
    const term = this.#focused(this.#options.wm.engine.focusedId)
    if (!term) return
    // The touch row belongs to Main. The keyboard belongs to the selected mount's document.
    const doc = term.mount.ownerDocument
    if (doc.hasFocus() && this.canFocus(doc)) this.#mirrorTarget(term)?.focus()
  }

  bindBackdrop(stage: HTMLElement, signal: AbortSignal): void {
    this.#options.styles?.bindBackdrop(stage, signal)
  }

  /** The focused terminal window's view, else the one used last. */
  visible(focusedId: string | null): View | undefined {
    return this.#windowInView(focusedId)?.view
  }

  /** Where the touch keys go: like `visible`, but a window still opening takes them itself. */
  keyTarget(focusedId: string | null): KeyTarget | undefined {
    const following = this.#options.session()?.state.phase === Phase.Following
    if (following && !this.#admitted()) return
    const term = following ? this.#focused(focusedId) : this.#windowInView(focusedId)
    if (!term) return following ? undefined : this.#stage
    if (term.mount.ownerDocument !== this.#options.document) return
    if (term.offer) return this.#mirrorTarget(term)
    if (following) return
    if (term.move || term.placeholder) return
    return term.field ?? term.view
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
    if (following) this.#selectMirror()
    const shell = this.#shellInView(following)
    if (shell === this.#shell) return
    this.#shell = shell
    this.#options.shellChanged(shell)
  }

  #shellInView(following: boolean): ShellReadiness {
    const term = this.#windowInView(this.#options.wm.engine.focusedId)
    if (!term || (following && !this.#currentMirror(term))) return ShellReadiness.Ended
    return term.port?.io.readiness ?? ShellReadiness.Starting
  }

  /** Status follows the last terminal in view. Only a focused mirror can keep its keys. */
  #selectMirror(): void {
    const view = this.#focused(this.#options.wm.engine.focusedId)?.view
    if (this.#selected === view) return
    this.#replayFocus?.abort()
    this.#selected?.keys.reset()
    this.#selected = view
  }

  #currentMirror(term: TerminalWindow): boolean {
    const session = this.#options.session()
    if (!term.offer || session?.state.phase !== Phase.Following) return false
    return this.#owns(term) && Boolean(session.mirrors?.extras.includes(term.offer))
  }

  #readyMirror(term: TerminalWindow): boolean {
    return (
      this.#currentMirror(term) &&
      term.port?.io.readiness === ShellReadiness.Ready &&
      term.view?.grant?.aborted === false
    )
  }

  #mirrorInput(term: TerminalWindow): boolean {
    return this.#readyMirror(term) && this.#options.wm.engine.focusedId === term.id
  }

  /** A transfer can still be finishing an edit on the outgoing route. Never refocus it. */
  #mirrorTarget(term: TerminalWindow): View | undefined {
    if (term.move || term.placeholder || term.mount.inert) return
    if (this.#options.wm.views.mountOf(term.id) !== term.mount) return
    if (this.#mirrorInput(term)) return term.view
  }

  /** The snapshot is authoritative, even when the phase and share IDs have not changed. */
  follow(mirrors: MirrorSet | undefined): void {
    this.forgetFirst()
    const { wm } = this.#options
    const pending = new Set(mirrors?.extras)
    for (const term of this.#windows.values()) {
      if (!term.offer || !pending.delete(term.offer)) this.#remove(term)
    }
    let focus = !this.#windows.size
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

  /** The page owns replay even without a presentation. Only an active binding may focus. */
  #focusReplayed(mount: HTMLElement, current: () => boolean, focus: () => void): void {
    const { binding, wm } = this.#options
    const active = binding()
    if (!active || active.aborted || !current() || !this.canFocus(mount.ownerDocument)) return
    const { layers } = wm.engine
    const eligible = () =>
      active === binding() &&
      !active.aborted &&
      current() &&
      this.canFocus(mount.ownerDocument) &&
      !layers.length &&
      wm.engine.layers === layers
    this.#replayFocus?.abort()
    this.#replayFocus = new AbortController()
    focusReplayed(mount, active, eligible, focus, this.#replayFocus)
  }

  leaveFollowing(): void {
    this.disposeWindows()
  }

  /** A new boot: window numbers restart, so every boot opens Terminal 1 first. */
  newBoot(bootId: number | undefined): void {
    this.#bootId = bootId
    this.#nextId = 1
    this.#nextNumber = 1
    this.#returnedNumbers.length = 0
    this.#shell = ShellReadiness.Starting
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
    this.#stage = new EarlyField(this.#options.consoleMount, first, () => this.#admitted())
  }

  /** No first shell is on its way any more. */
  forgetFirst(): void {
    this.#stage?.remove()
    this.#stage = undefined
    this.#first?.discard()
    this.#first = undefined
  }

  /** Focuses what types on the stage, if anything does. */
  focusStage(): void {
    this.#stage?.focus()
  }

  readonly #prompt = () =>
    new PromptReader((request) => this.#options.session()?.renderPrompt?.(request))

  /**
   * Makes a terminal out of sight for the next window. A shell starts with the size of its window's
   * terminal, and setting up the graphics for the first one takes a while.
   */
  async prepare(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    const { styles = new TerminalStyles(), wm } = this.#options
    const mount = stage(wm.outputs.main)
    try {
      const prepared = await prepareTerminal(
        mount,
        styles,
        signal,
        earlyFetch,
        INITIAL_GRID,
        this.#prompt,
      )
      if (signal?.aborted || this.#closed) {
        discard(prepared)
        signal?.throwIfAborted()
        return
      }
      this.#prepared = prepared
    } catch (error) {
      mount.remove()
      throw error
    }
  }

  /** Only Terminal 1 may adopt the parser receiving this boot's provisional console. */
  async prepareFirstShell(signal: AbortSignal): Promise<FirstShellDisplay> {
    signal.throwIfAborted()
    if (this.#closed || this.#reservation) throw new Error('First shell display unavailable')
    this.#reservation = signal
    signal.addEventListener('abort', this.#cancelReservation, { once: true })
    try {
      if (!this.#prepared) await this.prepare(signal)
      signal.throwIfAborted()
      if (!this.#prepared || this.#reservation !== signal)
        throw new Error('First shell display retired')
      return this.#prepared
    } catch (error) {
      if (this.#reservation === signal) this.discardPrepared()
      throw error
    }
  }

  readonly #cancelReservation = () => this.discardPrepared()

  /** The system stopped before a window took the terminal made for it. */
  discardPrepared(): void {
    discard(this.#takePrepared())
  }

  #takePrepared(): PreparedTerminal | undefined {
    this.#reservation?.removeEventListener('abort', this.#cancelReservation)
    this.#reservation = undefined
    const prepared = this.#prepared
    this.#prepared = undefined
    return prepared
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
  open(output = MAIN_OUTPUT, signal?: AbortSignal): Promise<string | null> {
    if (signal?.aborted) return Promise.resolve(null)
    return this.#open(new EarlyInput(), undefined, output, signal)
  }

  async #open(
    early: EarlyInput,
    first?: FirstShellPort,
    output = MAIN_OUTPUT,
    signal?: AbortSignal,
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
    const cancel = () => {
      if (!term.port && this.#owns(term)) this.#remove(term)
    }
    if (signal?.aborted) cancel()
    if (!this.#owns(term)) return null
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      await this.#start(session, term)
    } catch (error) {
      if (isLive(session, term.bootId)) this.#refused(term, describe(error), errno(error))
      else this.#remove(term)
    } finally {
      signal?.removeEventListener('abort', cancel)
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
    const canAdopt = doc === this.#options.document && (!this.#reservation || Boolean(source.first))
    const prepared = canAdopt ? this.#takePrepared() : undefined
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
        STAND_IN,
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
    const attached = () => {
      if (term.offer) return this.#mirrorInput(term)
      // Only the winning parser may encode the first window's pending edits.
      return current() && (term.port?.io.attached ?? !term.first)
    }
    if (!current()) return this.#remove(term)
    // Init has already opened the first terminal, so it needs no connection to init any more.
    if (!term.offer && !term.first && session.terminalOpenError)
      return this.#refused(term, session.terminalOpenError)
    const { prepared } = term
    term.prepared = undefined
    const view = await openTerminal(term.mount, {
      prompt: term.offer ? undefined : this.#prompt,
      initial: INITIAL_GRID,
      styles: this.#options.styles,
      currentMount: () => term.mount,
      shown: () => this.#options.wm.views.isShown(term.id),
      picture: TerminalPicture,
      request: earlyFetch,
      prepared,
      inputEnabled: () => this.#admitted() && (term.offer ? this.#mirrorInput(term) : current()),
      acceptsEdit: () => this.#acceptsEdit(term),
      resize: (cols, rows) =>
        this.transfers.propose(term, () => {
          if (!current()) return
          if (term.port) return term.port.io.resize(cols, rows)
          if (term.offer) return
          term.openingProposal = { cols, rows }
          term.first?.resize(cols, rows)
        }),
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
    this.#handField(term, view)
    this.transfers.recover(term)
    // A window that opens out of sight has no picture yet, and starts no GPU for one.
    this.transfers.releaseHidden(term)
    this.transfers.changed()
    if (!current()) return this.#remove(term)
    if (term.offer) {
      const changed = () => this.#mirrorChanged(term, view)
      const port = bindMirror(term.offer, view, this.#inputEnabled, changed)
      if (!port) return this.#remove(term)
      if (!current()) {
        await port.close()
        return this.#remove(term)
      }
      term.port = port
      return changed()
    }
    await this.#openLocal(session, term, view, current)
  }

  /** Borrow the prepared textarea while init's decision is pending, including across a reset. */
  #handField(term: TerminalWindow, view: View): void {
    const previous = term.field
    if (!previous) return
    if (term.first && term.early) {
      const enabled = () => this.#owns(term) && this.#admitted() && !term.placeholder
      term.field = new EarlyField(term.mount, term.early, enabled, undefined, view)
      return previous.handTo(term.field)
    }
    previous.handTo(view)
    term.field = undefined
  }

  #mirrorChanged(term: TerminalWindow, view: View): void {
    if (!this.#currentMirror(term)) return
    const ready = this.#readyMirror(term)
    const grant = view.grant
    if (!ready) {
      if (this.#selected === view) this.#replayFocus?.abort()
      this.transfers.restart(term)
    }
    term.mount.inert = !ready
    view.setInputEnabled(ready && this.#inputEnabled)
    this.transfers.changed()
    this.checkShell()
    if (!ready || !grant || grant.aborted || !this.#currentMirror(term)) return
    this.transfers.recover(term)
    const shown = () =>
      !grant.aborted &&
      view.grant === grant &&
      this.#selected === view &&
      this.#mirrorTarget(term) === view
    this.#focusReplayed(term.mount, shown, view.focus)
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
      output: {
        write: (bytes) => (this.#owns(term) ? view.write(bytes) : undefined),
        applySize: (size) => (this.#owns(term) ? view.applySize(size) : undefined),
        serialize: (expected) => (this.#owns(term) ? view.serialize(expected) : undefined),
      },
      cancelled: () => !current(),
      onExited: () => this.#remove(term),
      onFailed: (message, startup) => {
        if (!current()) return
        if (startup) this.#refused(term, message, startup.errno, startup.file)
        else this.#options.report(message)
      },
    }
    const initial = term.openingProposal ?? view.proposal()
    const port = term.first
      ? await term.first.open(initial, callbacks)
      : await session.openExtraTerminal(initial, callbacks)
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
    const { cols, rows } = term.openingProposal ?? initial
    term.openingProposal = undefined
    port.io.resize(cols, rows)
    void term.early
      ?.deliver((bytes) => port.io.send(bytes))
      .catch((error: unknown) => {
        if (current()) this.#options.report(describe(error))
      })
    if (term.field && current()) {
      term.field.handTo(view)
      term.field = undefined
      this.transfers.changed()
    }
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
    this.#selected = undefined
    this.#bootId = undefined
    for (const term of Array.from(this.#windows.values())) this.#remove(term)
  }

  /** The page is closing. */
  dispose(): void {
    this.forgetFirst()
    this.disposeWindows()
    this.#closed = true
    this.discardPrepared()
  }

  #remove(term: TerminalWindow): void {
    if (!this.#retire(term)) return
    if (term.offer && term.port) {
      void term.port
        .close()
        .catch((error: unknown) => this.#options.report(describe(error)))
        .finally(() => this.#dispose(term))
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
    if (term.port && !term.offer) term.port.io.output = undefined
    if (!term.port) void term.first?.close()
    this.#recent = this.#recent.filter((other) => other !== term.id)
    this.#options.wm.removeWindow(term.id, term.mount)
    this.checkShell()
    return true
  }

  #dispose(term: TerminalWindow): void {
    afterWindowExit(term.mount, () => {
      term.view?.dispose()
      term.prepared?.dispose()
      term.mount.remove()
    })
  }
}

function discard(prepared: PreparedTerminal | undefined): void {
  prepared?.dispose()
  prepared?.mount.remove()
}
