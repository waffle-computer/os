import { CompositorHost } from '../compositor/host'
import { PageLoad } from '../../scripts/update-contract'
import { FailedLoad } from '../session/load'
import { reloadPage } from '../session/reload'
import { connectSession, SessionStart } from './session-start'
import type { Session } from '../session/session'
import type { ShellReadiness } from '../session/shell-startup'
import { HaltReason, Phase, Remedy, Wait, type State } from '../session/state'
import { describe } from '../session/storage'
import { TerminalStyles, type TerminalAppearance } from '../terminal/appearance'
import type { View } from '../terminal/terminal'
import {
  LayerKind,
  ShellMode,
  validateTitleBarHeight,
  WindowKind,
  type OutputDrop,
  type LayoutModeValue,
  type KeyboardClient,
  type LayerEntry,
  type WindowConfigure,
} from '../wm'
import type { KeyTarget } from './accessory'
import { ShellBinding, conceal } from './shell/binding'
import type { ShellHost, ShellOptions, ShellParts, ShellSlots } from './host'
import { ConfirmBar, type ConfirmRequestOptions } from './confirm-bar'
import { bindLiveConfirmations, LiveConfirm, Recovery } from './recovery'
import { StatusLine } from './status'
import { requiredLoad } from '../update/load'
import { cancelEarlyDownloads, rememberPrograms } from '../early/downloads'
import { EarlyField } from './early-field'
import { EarlyInput } from './early-input'
import { ConsoleUi } from './shell/console-mode'
import { DesktopUi } from './shell/desktop-mode'
import {
  mayTakeFocus,
  PowerMode,
  type DesktopPresentation,
  type PowerModeValue,
  type ShellUi,
  type ShellUiContext,
} from './shell/ui'
import { ShellWm, type ShellWmCallbacks } from './shell/wm'
import { SystemLog, type SystemScreen } from './system-log'
import {
  consoleFailed,
  FIRST_TERMINAL_TITLE,
  openConsole,
  Terminals,
  type TerminalsOptions,
} from './terminals'
import { WaylandTransfers } from './wayland-transfer'

const COMPOSITOR_UNAVAILABLE = 'Compositor unavailable'
/**
 * How long a failed console waits for proof of an update, from its failure. It leaves room for the
 * check of the missing file, and a stalled download cannot hide the failure for longer.
 */
export const UPDATE_PROOF_LIMIT_MS = 5_000

const POWER_CONFIRM: Readonly<Record<PowerModeValue, ConfirmRequestOptions>> = {
  [PowerMode.PowerOff]: {
    id: LiveConfirm.PowerOff,
    title: 'Power off and close open apps?',
    confirmLabel: 'Power off',
    danger: true,
  },
  [PowerMode.Reboot]: {
    id: LiveConfirm.Reboot,
    title: 'Reboot and close open apps?',
    confirmLabel: 'Reboot',
    danger: true,
  },
}

/** A pending confirmation is a layer, so `Escape` reaches it; it never holds focus. */
function confirmLayer(id: string): LayerEntry {
  return {
    id,
    kind: LayerKind.Confirm,
    parentId: null,
    connectionGen: null,
    holdsFocus: false,
    dismissOnEscape: true,
    dismissOnOutside: false,
  }
}

function isLive(state: State): boolean {
  return state.phase === Phase.Ready && !state.closing
}

export interface PageHostInit {
  /** Keep `roots.stage` concealed until the first `attach()`. Defaults to `true`. */
  readonly conceal?: boolean
  readonly presentation?: DesktopPresentation
}

/** Whether either answer is true, as soon as that is known. */
function firstTrue(...answers: readonly Promise<boolean>[]): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>()
  for (const answer of answers) void answer.then((yes) => yes && resolve(true))
  void Promise.all(answers).then((all) => resolve(all.includes(true)))
  return promise
}

/** One page owns the session hooks and the client resources. Only the presentation changes. */
class PageHost implements ShellWmCallbacks, ShellHost {
  readonly #page = new AbortController()
  readonly #desktop?: DesktopPresentation
  readonly #wm: ShellWm
  readonly #waylandTransfers: WaylandTransfers
  readonly #bar: ConfirmBar
  readonly #status = new StatusLine()
  readonly #recovery: Recovery
  #binding?: ShellBinding
  #reveal?: () => void
  #field?: EarlyField
  readonly #terminalStyles: TerminalStyles
  #terminals!: Terminals
  /** Where the system writes. It comes with `#terminals`. */
  #screen!: SystemScreen
  #starting?: Promise<void>
  #opening?: Promise<void>
  #consoleReady?: Promise<void>
  #consolePrepared = false
  #updateOffered = false
  readonly #consoleLoad = new AbortController()
  #failedStart?: FailedLoad
  #loading?: Promise<void>
  #closing?: Promise<void>
  #session: Session | undefined
  readonly #startup = new SessionStart(
    (session) => this.#open(session),
    (detail, reload) => {
      if (this.#closing) return
      this.#discardInput()
      cancelEarlyDownloads()
      if (!reload) return this.#recovery.unavailable(detail)
      this.#updateOffered = true
      this.#recovery.updated(detail, reload)
    },
    () => {
      this.#bar.cancelAll()
      return reloadPage()
    },
    () => this.#awaitConsoleReady(),
  )
  #compositor: CompositorHost | undefined
  #compositorGeneration = 0
  #activeBootId: number | undefined
  #following = false
  #mirrorReset = false

  constructor(
    private readonly options: ShellOptions,
    init?: PageHostInit,
  ) {
    const { roots, mode } = options
    if (mode === ShellMode.Desktop) this.#desktop = init?.presentation
    const titleBarHeightPx = this.#desktop?.titleBarHeightPx ?? options.titleBarHeightPx
    if (titleBarHeightPx !== undefined) validateTitleBarHeight(titleBarHeightPx)
    if (Object.values(roots).some((root: HTMLElement) => root.ownerDocument !== document))
      throw new Error('Shell roots must belong to this page')
    if (
      roots.stage.parentElement !== roots.main ||
      roots.stage === roots.console ||
      roots.console === roots.terminal ||
      !roots.stage.contains(roots.console) ||
      !roots.console.contains(roots.terminal)
    )
      throw new Error('Missing shell resource area')
    this.#terminalStyles = new TerminalStyles(options.terminalAppearance)
    this.#wm = new ShellWm(roots.stage, mode, this, this.#page.signal, titleBarHeightPx)
    // Capture detached bounds immediately while ShellWm's layout measurement is still clean.
    const concealBounds = init?.conceal === false ? undefined : roots.stage.getBoundingClientRect()
    this.#waylandTransfers = new WaylandTransfers(this.#wm, () => this.#compositor)
    this.#wm.setNewTerminalAvailable(false)
    if (options.cardLook) this.#wm.views.setCardLook(options.cardLook)
    this.#terminalStyles.bindBackdrop(roots.stage, this.signal)
    if (concealBounds !== undefined) this.#reveal = conceal(roots.stage, concealBounds)
    const previous = roots.main.dataset.shell
    roots.main.dataset.shell = mode
    this.#page.signal.addEventListener(
      'abort',
      () => {
        if (previous === undefined) delete roots.main.dataset.shell
        else roots.main.dataset.shell = previous
      },
      { once: true },
    )
    this.#bar = new ConfirmBar({
      open: (id) => this.#wm.openLayer(confirmLayer(id)),
      close: (id) => this.#closePrompt(id),
    })
    this.#recovery = new Recovery(this.#bar, this.#status, {
      isCurrent: (state) => this.#session?.state === state,
      reload: (state) => void this.#session?.reloadUpdate(state),
      reopen: () => this.#reopen(),
      openBootMenu: options.onBootMenu,
      eraseWorkspace: () => this.#eraseWorkspace(),
      startFresh: () => this.#startFresh(),
      settleFailedReset: (retry) => this.#settleFailedReset(retry),
      report: (message) => this.#report(message),
    })
  }

  get signal(): AbortSignal {
    return this.#page.signal
  }

  subscribeTitle(listener: (suffix?: string) => void): void {
    this.#status.subscribe(({ titleSuffix }) => listener(titleSuffix), this.signal)
  }

  get #ui(): ShellUi | undefined {
    return this.#binding?.ui
  }

  #enabled = () => this.#binding?.enabled === true && !this.#closing

  attach(slots: ShellSlots, parts: ShellParts, signal?: AbortSignal) {
    signal?.throwIfAborted()
    if (this.#closing) throw new Error('The page host is closing')
    if (this.#binding) throw new Error('Shell already presented')
    const { stage } = this.options.roots
    const { status, touchKeys } = slots
    const unavailable = (slot: HTMLElement) =>
      slot.ownerDocument !== stage.ownerDocument || slot.contains(stage) || stage.contains(slot)
    if (
      unavailable(status) ||
      unavailable(touchKeys) ||
      status.contains(touchKeys) ||
      touchKeys.contains(status) ||
      status.childElementCount
    )
      throw new Error('Shell controls need separate leaves outside the stage')
    const controls = this.#desktop?.parts(this.#wm, this.options.roots.main)
    const view = new ShellBinding(slots, controls ? { ...parts, ...controls } : parts)
    const dispose = () => this.#detach(view)
    this.#binding = view
    signal?.addEventListener('abort', dispose, { once: true, signal: view.signal })
    try {
      this.#reveal?.()
      this.#reveal = undefined
      view.mount(this.options, {
        wm: this.#wm,
        bar: this.#bar,
        status: this.#status,
        target: () => this.#keyTarget(),
        renderKeys: () => this.#renderKeys(),
        restoreFocus: () => this.#restoreIfFree(),
        fail: (error) => this.#failed(view, error),
      })
      view.signal.throwIfAborted()
      if (this.#terminals) this.#buildMode(view)
      view.signal.throwIfAborted()
      view.activate(this.options.roots, () => this.#fit())
      this.#terminals?.setInputEnabled(true)
      view.keys?.syncControl()
      this.#compositor?.setInputEnabled(true)
      this.#restoreIfFree()
      view.signal.throwIfAborted()
      return { dispose }
    } catch (error) {
      dispose()
      throw error
    }
  }

  #detach(view: ShellBinding): void {
    if (this.#binding !== view || view.signal.aborted) return
    const { stage } = this.options.roots
    const bounds = stage.getBoundingClientRect()
    try {
      // Invalidate the presenter, document sensors and frame roles before any blur callback.
      view.retire()
      this.#compositor?.setInputEnabled(false)
      this.#field?.retireInput()
      this.#terminals?.setInputEnabled(false)
      this.#reveal = conceal(stage, bounds)
    } finally {
      this.#binding = undefined
    }
  }

  setTerminalAppearance(appearance?: TerminalAppearance): void {
    if (this.#closing) throw new Error('The page host is closing')
    this.#terminalStyles.set(appearance)
  }

  start(): Promise<void> {
    if (this.#closing) return Promise.reject(new Error('The page host is closing'))
    if (this.#starting) return this.#starting
    if (!this.#binding && !this.#reveal) this.#reveal = conceal(this.options.roots.stage)
    const start = Promise.withResolvers<void>()
    this.#starting = start.promise
    const opening = Promise.withResolvers<void>()
    this.#opening = opening.promise
    void this.#opening.catch(() => {})
    const consoleReady = this.#opening.then(
      () => this.#prepareShell(),
      (cause: unknown) => this.#consoleFailed(cause),
    )
    void consoleReady.catch(() => {})
    this.#consoleReady = consoleReady
    this.#recovery.booting({ message: 'Opening terminal…' })
    void this.#openStage().then(opening.resolve, opening.reject)
    const loading = this.#startup.open()
    void loading.catch(() => {})
    this.#loading = loading
    void Promise.all([consoleReady, loading]).then(
      () => start.resolve(),
      async (error: unknown) => {
        if (this.#closing) return start.resolve()
        await this.#close().catch(start.reject)
        start.reject(error)
      },
    )
    return start.promise
  }

  /**
   * After an update the files of the console, the session or both are gone. Either one proves it, and
   * the console can fail while the session is still loading.
   */
  async #consoleFailed(cause: unknown): Promise<void> {
    const load = cause instanceof FailedLoad ? cause : new FailedLoad(cause, Promise.resolve(false))
    if (this.#updateOffered) return load.stop()
    if (!this.#closing) this.#recovery.checkingUpdate()
    const limit = setTimeout(() => this.#endStalledImport(), UPDATE_PROOF_LIMIT_MS)
    const updated = await firstTrue(this.#startup.expired, load.verified)
    clearTimeout(limit)
    if (this.#updateOffered) return load.stop()
    if (updated && !this.#closing) return this.#startup.offerReload(load.error)
    if (!this.#closing) this.#keepChecks(load)
    throw load.error
  }

  /** An import that has failed is being checked, and that check has its own limit. */
  #endStalledImport(): void {
    if (!this.#startup.check) this.#startup.dispose()
  }

  /** The checks that are still running belong to the failure from here, not to this host. */
  #keepChecks({ error, late }: FailedLoad): void {
    const { check } = this.#startup
    if (!check) this.#startup.dispose()
    this.#failedStart = new FailedLoad(
      error,
      Promise.resolve(false),
      check ? firstTrue(check, late) : late,
      () => this.#stopChecks(),
    )
  }

  #stopChecks(): void {
    this.#startup.dispose()
    this.#consoleLoad.abort()
  }

  /**
   * The failed start with its running checks, once. The caller shows the failure and stops them.
   * Without a caller, `shutdown` stops them.
   */
  takeFailedStart(): FailedLoad | undefined {
    const failed = this.#failedStart
    this.#failedStart = undefined
    return failed
  }

  #prepareShell(): void {
    if (this.#closing || this.#session || this.#updateOffered) return
    this.#consolePrepared = true
    this.#bar.cancelAll()
    this.#awaitShell()
  }

  #awaitConsoleReady(): Promise<void> | void {
    if (this.#consolePrepared) return
    return this.#consoleReady
  }

  #openStage(): Promise<void> {
    return this.options.mode === ShellMode.Console ? this.#openConsole() : this.#openDesktop()
  }

  /**
   * The system's messages need no terminal, so they and the desktop are there at once. A terminal is
   * made meanwhile: without its files the page can't go on.
   */
  async #openDesktop(): Promise<void> {
    const { terminal } = this.options.roots
    const log = new SystemLog(terminal, this.#terminalStyles, () => this.#restoreIfFree())
    this.#present(log)
    this.#terminals.awaitFirst()
    this.#restoreIfFree()
    const { signal } = this.#consoleLoad
    await requiredLoad(PageLoad.Console, () => this.#terminals.prepare(signal), signal)
  }

  async #openConsole(): Promise<void> {
    const { terminal } = this.options.roots
    const first = new EarlyInput()
    const field = new EarlyField(terminal, first, this.#enabled)
    this.#field = field
    this.#restoreIfFree()
    if (this.#closing) return
    const open = () =>
      openConsole(terminal, {
        styles: this.#terminalStyles,
        session: () => this.#session,
        mirror: () => this.#terminals?.mirrorConsole,
        signal: this.#consoleLoad.signal,
        early: () => {
          const early = this.#terminals ? this.#terminals.first : first
          return early && ((bytes) => early.write(bytes))
        },
        controlChanged: () => this.#binding?.keys?.syncControl(),
        inputEnabled: this.#enabled,
        report: (message) => this.#report(message),
      })
    const console = await requiredLoad(PageLoad.Console, open, this.#consoleLoad.signal)
    if (this.#closing) {
      console.dispose()
      return
    }
    this.#present(console, { console, first })
    field.handTo(console)
    this.#field = undefined
  }

  /** The stage is there: the mode can be built around it. */
  #present(screen: SystemScreen, options: Pick<TerminalsOptions, 'console' | 'first'> = {}): void {
    const { terminal } = this.options.roots
    this.#screen = screen
    this.#terminals = new Terminals({
      ...options,
      styles: this.#terminalStyles,
      inputEnabled: this.#enabled,
      document: terminal.ownerDocument,
      consoleMount: terminal,
      binding: () => this.#binding?.signal,
      hasPrompt: () => this.#bar.visible,
      wm: this.#wm,
      session: () => this.#session,
      consoleInFront: () => this.#consoleInFront(),
      controlChanged: () => this.#binding?.keys?.syncControl(),
      shellChanged: (readiness) => this.#shellChanged(readiness),
      refused: (message) => {
        if (screen instanceof SystemLog) screen.notice(message)
        this.#recovery.notice(message)
      },
      downloadFailed: (advice) => this.#recovery.notice(advice, { untilShell: true }),
      report: (message) => this.#report(message),
    })

    const view = this.#binding
    if (view) {
      try {
        this.#buildMode(view)
      } catch (error) {
        // A failed page presentation cannot admit a shell behind an empty stage.
        if (this.#desktop) throw error
        this.#failed(view, error)
      }
      if (!view.signal.aborted) this.#fit()
    }
    this.#terminals.setInputEnabled(this.#enabled())
  }

  #failed(view: ShellBinding, error: unknown): void {
    if (view.signal.aborted) return
    if (!view.enabled) throw error
    this.#detach(view)
    const report = this.options.onPresentationError
    if (!report) return this.#report(describe(error))
    // A frame update can fail during WM dispatch. Let it unwind before the host reattaches.
    queueMicrotask(() => report(error))
  }

  #buildMode(view: ShellBinding): void {
    const { roots: elements } = this.options
    const { signal } = view
    const context: ShellUiContext = {
      parts: view.parts,
      following: this.#following ? { mirrors: this.#session?.mirrors } : undefined,
      active: () => view.enabled && view.ui !== undefined,
      readiness:
        this.#following || this.#activeBootId !== undefined ? this.#terminals.shell : undefined,
      status: this.#status.get().text,
      pendingClipboard: this.#compositor?.hasPendingClipboardExport,
      onCardLookChange: this.options.onCardLookChange,
      fail: (error) => this.#failed(view, error),
      main: elements.main,
      stage: elements.stage,
      console: elements.console,
      touchKeys: view.slots.touchKeys,
      wm: this.#wm,
      terminals: this.#terminals,
      waylandTransfers: this.#waylandTransfers,
      bar: this.#bar,
      signal,
      session: () => {
        if (signal.aborted || this.#closing || !this.#session) return
        if (isLive(this.#session.state)) return this.#session
      },
      setTerminalAppearance: (appearance) => {
        if (!signal.aborted) this.setTerminalAppearance(appearance)
      },
      restoreFocus: () => {
        if (!signal.aborted && this.#enabled()) this.#restoreFocus()
      },
      newTerminal: (output) =>
        signal.aborted || !this.#session?.canRequestTerminal
          ? Promise.resolve(null)
          : this.#terminals.open(output),
      confirmClipboard: () => {
        if (!signal.aborted) void this.#compositor?.confirmPendingClipboardExport()
      },
      discardClipboard: () => {
        if (!signal.aborted) this.#compositor?.discardPendingClipboardExport()
      },
      power: (powerMode, confirm) => {
        if (!signal.aborted) void this.#power(powerMode, confirm)
      },
    }

    const ui = this.#mountMode(context)
    signal.throwIfAborted()
    view.ui = ui
    if (context.following) ui.following(context.following.mirrors)
    this.#status.subscribe(({ text }) => ui.status(text), signal)
  }

  #mountMode(context: ShellUiContext): ShellUi {
    if (this.#desktop) return this.#desktop.mount(context)
    if (this.options.mode === ShellMode.Console) return new ConsoleUi(context)
    return new DesktopUi(context)
  }

  #consoleInFront(): boolean {
    if (this.#ui) return this.#ui.consoleInFront()
    return (
      this.#activeBootId === undefined ||
      (this.options.mode === ShellMode.Console && this.#wm.engine.frame.get().consoleFocused)
    )
  }

  /** The terminal the user looks at. Desktop mode has none while no window is open. */
  #visible(): View | undefined {
    if (this.#consoleInFront()) return this.#terminals.console
    return this.#terminals.visible(this.#wm.engine.focusedId)
  }

  /** Request close before joining pending setup. Session still owns the drain and final save. */
  shutdown(): Promise<void> {
    this.takeFailedStart()?.stop()
    return this.#close()
  }

  #close(): Promise<void> {
    if (this.#closing) return this.#closing
    const stop = Promise.withResolvers<void>()
    this.#closing = stop.promise
    void this.#shutdown().then(stop.resolve, stop.reject)
    return stop.promise
  }

  async #shutdown(): Promise<void> {
    if (!this.#failedStart) this.#stopChecks()
    if (this.#binding) this.#detach(this.#binding)
    this.#field?.remove()
    const session = this.#session
    try {
      if (session) {
        await session.close()
        const { phase, haltReason, saveError, message } = session.state
        const failure =
          saveError ??
          (phase !== Phase.Closed || haltReason !== HaltReason.InitExited ? message : undefined)
        if (failure) throw new Error(failure)
        if (phase !== Phase.Closed) throw new Error('Could not close the workspace.')
      }
    } finally {
      await this.#opening?.catch(() => {})
      await this.#loading?.catch(() => {})
      this.#stopCompositor()
      if (this.#following) this.#terminals.leaveFollowing()
      this.#terminals?.dispose()
      this.#screen?.dispose()
      this.#reveal?.()
      this.#page.abort()
      this.#session = undefined
    }
  }

  /** Loads the session module, then boots; a failure offers a retry in the confirm bar. */
  async #load(): Promise<void> {
    if (this.#closing || this.#session) return
    this.#bar.cancelAll()
    this.#awaitShell()
    const loading = this.#startup.open()
    this.#loading = loading
    await loading
  }

  #open(session: Session): void {
    if (this.#closing) return
    this.#session = session
    const { console } = this.#terminals
    if (console) {
      const { columns, rows } = console.geometry()
      session.resize(columns, rows)
    }
    bindLiveConfirmations(session, this.#bar)
    const { state } = session
    const closed = state.phase === Phase.Closed && !state.closing ? state : undefined
    connectSession(
      session,
      this.options.roots.main.ownerDocument,
      (bytes) => this.#screen.write(bytes),
      {
        firstWindowTitle: console ? undefined : FIRST_TERMINAL_TITLE,
        onBeforeLocalConsole: () => {
          this.#screen.clear()
          this.#mirrorReset = false
        },
        onPrimaryExited: (failure) => {
          this.#terminals.consoleExited()
          if (this.#closing) return
          void this.#power(PowerMode.PowerOff, false, failure && consoleFailed(failure))
        },
        onShellStarted: () => this.#recovery.shellStarted(),
        onOutputError: (error) => this.#report(describe(error)),
        onSaveError: (message) => this.#report(message),
        onStopping: async () => this.#stopping(),
        onChange: (next) => {
          // A shutdown published before connection may still be queued for delivery.
          if (next !== closed) this.#changed(next)
        },
      },
      this.signal,
    )
    if (!closed) return this.#changed(session.state)
    if (closed.haltReason || closed.remedy || closed.saveError || closed.message)
      return this.#changed(closed, { replay: true })
    void session.open()
  }

  configure(configure: WindowConfigure): void {
    this.#compositor?.handleWindowConfigure(configure)
  }

  #mayTakeFocus(id: string | null, explicit: boolean): boolean {
    const { roots } = this.options
    const doc = id === null ? undefined : this.#wm.views.mountOf(id)?.ownerDocument
    if (this.#following) return this.#terminals.canFocus(doc, explicit)
    return explicit || mayTakeFocus(roots, doc)
  }

  focusChanged(focusedId: string | null, explicit: boolean): void {
    const takeFocus = this.#mayTakeFocus(focusedId, explicit)
    this.#compositor?.handleWindowFocusChanged(focusedId, takeFocus)
    if (!this.#terminals) return
    if (focusedId !== null) this.#terminals.focus(focusedId, takeFocus)
    else this.#ui?.focusCleared(takeFocus)
    this.#ui?.focusChanged?.(focusedId, takeFocus)
    this.#terminals.checkShell()
  }

  focusRefreshed(focusedId: string, explicit: boolean): void {
    if (this.#mayTakeFocus(focusedId, explicit)) this.#restoreDomFocus(focusedId)
  }

  #closePrompt(id: string): void {
    this.#wm.engine.afterRun(() => this.#wm.closeLayer(id))
  }

  closeRequested(id: string): void {
    if (this.#wm.engine.get(id)?.kind === WindowKind.App) return this.#ui?.closeRequested?.(id)
    if (this.#compositor?.handleWindowCloseRequested(id)) return
    if (this.#terminals?.has(id)) void this.#terminals.close(id)
  }

  layerDismissed(layer: LayerEntry): void {
    if (layer.kind === LayerKind.Confirm) {
      this.#bar.handleLayerDismissed(layer.id)
      return
    }
    if (this.#ui?.layerDismissed(layer)) return
    this.#compositor?.handleLayerDismissed(layer)
  }

  layoutApplied(): void {
    this.#compositor?.handleLayoutReported()
  }

  windowHeld(id: string | null): void {
    this.#compositor?.handleWindowHeld(id)
  }

  canTransfer(id: string, mount: HTMLElement): boolean {
    return this.#terminals?.transfers.available(id, mount) ?? false
  }

  outputDrop(drop: OutputDrop): void {
    this.#terminals?.transfers.drop(drop)
  }

  newTerminal(output: string): void {
    if (this.#session?.canRequestTerminal) this.#ui?.newTerminal(output)
  }

  toggleOverview(): boolean {
    return this.#ui?.toggleOverview() ?? false
  }

  keyboard(): KeyboardClient | null {
    const host = this.#compositor
    if (!host || !this.#enabled()) return null
    return {
      acceptsInput: (target) => host.acceptsInput(target),
      ownsImeField: (windowId, target) => host.ownsImeField(windowId, target),
      keyDown: (event) => host.handleKeyDown(event),
      keyUp: (event) => host.handleKeyUp(event),
      blur: () => host.handleBlur(),
    }
  }

  #changed(state: State, options?: { replay: boolean }): void {
    if (this.#closing) return
    const session = this.#session
    const current = session?.state === state
    if (state.phase !== Phase.Booting) cancelEarlyDownloads()
    this.#wm.setNewTerminalAvailable(Boolean(session?.canRequestTerminal))
    if (state.phase === Phase.Following) {
      if (!this.#following) this.#discardInput()
      if (session && current) this.#follow(session)
      return
    }
    if (this.#following) {
      this.#following = false
      this.#terminals.leaveFollowing()
      this.#ui?.stopped()
    }
    if (state.closing) {
      this.#recovery.cancel()
      return
    }
    if (state.phase === Phase.Booting) {
      this.#activeBootId = undefined
      if (!this.#mirrorReset) this.#screen.clear()
      this.#terminals.awaitFirst()
      if (current) {
        this.#recovery.booting(state)
        this.#restoreIfFree()
      }
      return
    }
    if (state.phase !== Phase.Ready) {
      this.#discardInput()
      this.#terminals.discardPrepared()
    }
    if (state.phase === Phase.Resetting) {
      this.#bar.cancelAll()
      this.#ui?.stopped()
      this.#screen.clear()
      if (current) this.#recovery.resetting()
      return
    }
    if (state.phase !== Phase.Ready) {
      this.#stopCompositor()
      this.#ui?.stopped()
      if (current) this.#recovery.render(state, options)
      return
    }
    if (!current) return
    // `onChange(Ready)` fires again for the same boot (save errors); only a new boot opens.
    if (state.bootId === this.#activeBootId) {
      this.#recovery.live(state, this.#terminals.shell)
      return
    }
    rememberPrograms()
    this.#activeBootId = state.bootId
    this.#terminals.newBoot(state.bootId)
    this.#recovery.live(state, this.#terminals.shell)
    this.#recovery.opened(state)
    void this.#startCompositor()
    const admit = () => {
      if (this.options.mode === ShellMode.Console) this.#terminals.useConsole()
      else void this.#terminals.openFirst()
    }
    if (this.#ui) this.#ui.booted(admit)
    else admit()
  }

  #follow(session: Session): void {
    this.#following = true
    const { mirrors } = session
    if (mirrors?.console) this.#mirrorReset = true
    this.#terminals.follow(mirrors)
    this.#ui?.following(mirrors)
    this.#terminals.checkShell()
    if (!mirrors) return this.#recovery.render(session.state)
    this.#shellChanged(this.#terminals.shell)
  }

  /** A shell is on its way: typing waits for it from here on. */
  #awaitShell(): void {
    this.#terminals.awaitFirst()
    this.#recovery.booting()
  }

  /** Report the shell in view independently of boot completion and input delivery. */
  #shellChanged(readiness: ShellReadiness): void {
    const session = this.#session
    if (!session || this.#closing) return
    if (session.state.phase === Phase.Following) {
      if (!session.mirrors) return
      this.#ui?.shellChanged(readiness)
      this.#recovery.following(readiness)
      return
    }
    if (!isLive(session.state)) return
    this.#ui?.shellChanged(readiness)
    this.#recovery.live(session.state, readiness)
  }

  /** A startup can lose its input queue before a live session exists to call onStopping. */
  #discardInput(): void {
    this.#binding?.keys?.endBoot()
    this.#activeBootId = undefined
    this.#terminals?.forgetFirst()
  }

  #stopping(): void {
    this.#wm.setNewTerminalAvailable(false)
    this.#discardInput()
    this.#recovery.cancel()
    this.#bar.cancelAll()
    this.#stopCompositor()
    this.#terminals.disposeWindows()
    this.#ui?.stopped()
  }

  async #startCompositor(): Promise<void> {
    const session = this.#session
    if (!session || this.#compositor || !isLive(session.state)) return
    const generation = ++this.#compositorGeneration
    try {
      const wayland = await session.openWayland()
      if (
        this.#closing ||
        session.state.bootId !== this.#activeBootId ||
        generation !== this.#compositorGeneration ||
        !isLive(session.state)
      )
        return
      this.#compositor = new CompositorHost({
        container: this.options.roots.stage,
        overlayRoot: this.options.roots.main,
        wm: this.#wm.compositorPort,
        wayland,
        inputEnabled: this.#enabled(),
        // Console mode already uses the bar for the action that completes a denied copy.
        onClipboardStatus: (message) => this.#status.announce(message),
        onClipboardPending: (pending) => this.#ui?.setPendingClipboard(pending),
        onError: (message) => this.#report(message),
        onTextFieldKnown: () => this.#renderKeys(),
      })
    } catch (error) {
      await this.#liveFailure(session, generation, error)
    }
  }

  async #liveFailure(session: Session, generation: number, error: unknown): Promise<void> {
    // Worker errors and closed listeners have no attributable module failure.
    if (!(error instanceof FailedLoad) || !(await error.late)) return
    if (session !== this.#session || generation !== this.#compositorGeneration) return
    if (!isLive(session.state) || session.state.bootId !== this.#activeBootId) return
    this.#recovery.offer(session, describe(error.error))
  }

  #stopCompositor(): void {
    this.#compositorGeneration++
    this.#compositor?.dispose()
    this.#compositor = undefined
    this.#ui?.setPendingClipboard(false)
  }

  #reopen(): void {
    const session = this.#session
    if (!session) {
      void this.#load()
      return
    }
    this.#bootAgain()
    void session.open()
  }

  #eraseWorkspace(): void {
    this.#bootAgain()
    void this.#session?.eraseWorkspace()
  }

  #startFresh(): void {
    this.#bootAgain()
    void this.#session?.startFresh()
  }

  #bootAgain(): void {
    this.#bar.cancelAll()
    if (!this.#mirrorReset) this.#screen.clear()
    this.#awaitShell()
    this.#terminals.focusStage()
  }

  async #settleFailedReset(retry: boolean): Promise<void> {
    const session = this.#session
    if (!session) return
    if (retry) await session.resetHome()
    else await session.close()
  }

  async #power(mode: PowerModeValue, confirm: boolean, reason?: string): Promise<void> {
    const session = this.#session
    if (!session || !isLive(session.state)) return
    if (confirm && this.#wm.hasWindows(WindowKind.Wayland)) {
      const { bootId } = session.state
      const accepted = await this.#bar.request(POWER_CONFIRM[mode]).catch(() => false)
      if (!accepted || this.#closing || !isLive(session.state) || session.state.bootId !== bootId)
        return
    }
    this.#wm.setNewTerminalAvailable(false)
    await session.requestPowerAction(mode, undefined, reason)
  }

  #renderKeys(): void {
    const frame = this.#wm.engine.frame.get()
    const { focusedId } = frame
    const held = focusedId !== null && Boolean(this.#compositor?.awaitsTextField(focusedId))
    this.#binding?.keys?.render(frame, held)
  }

  /** What the touch keys type into. */
  #keyTarget(): KeyTarget | undefined {
    if (!this.#terminals) return this.#field
    if (this.#session?.state.phase === Phase.Following)
      return this.#terminals.keyTarget(this.#wm.engine.focusedId)
    // Between boots there is neither a live shell nor an early input queue.
    if (this.#activeBootId === undefined && !this.#terminals.first) return
    return this.#terminals.keyTarget(this.#wm.engine.focusedId)
  }

  /** A local desktop keeps page errors in its log. Every other view needs the bar. */
  #report(message: string): void {
    if (this.#session?.state.phase !== Phase.Following && this.#screen instanceof SystemLog) {
      this.#screen.notice(message)
      if (this.#consoleInFront()) return
    }
    this.#recovery.notice(message)
  }

  #restoreDomFocus(id: string): void {
    if (!this.#enabled() || !this.#terminals) return
    if (this.#terminals.focus(id)) return
    if (this.#wm.engine.get(id)?.kind === WindowKind.App) return this.#ui?.focusChanged?.(id, true)
    this.#compositor?.restoreWindowDomFocus(id)
  }

  #restoreIfFree(): void {
    const doc = this.options.roots.main.ownerDocument
    if (!this.#enabled() || doc.activeElement !== doc.body) return
    if (this.#field) return this.#field.focus()
    if (this.#terminals) this.#restoreFocus()
  }

  /** The confirm bar closed: focus returns to the focused window, else to the stage. */
  #restoreFocus(): void {
    const state = this.#session?.state
    if (state?.wait === Wait.Retirement || state?.remedy === Remedy.Unavailable) return
    if (this.#following) return this.#terminals.restoreMirrorFocus()
    const focused = this.#wm.engine.focusedId
    if (focused !== null) {
      this.#restoreDomFocus(focused)
      return
    }
    if (this.#ui?.consoleInFront()) this.#terminals.focusStage()
  }

  /** The windows are drawn at the new size in the same frame as the page around them. */
  #fit(): void {
    this.#wm.updateViewport(this.#binding?.keys)
    this.#wm.engine.frame.flush()
    this.#compositor?.updateOutput({
      width: Math.max(1, Math.round(window.innerWidth)),
      height: Math.max(1, Math.round(window.innerHeight)),
      scale: Math.max(1, window.devicePixelRatio || 1),
    })
  }

  controller() {
    return {
      // An offered reload can leave the page without a terminal.
      visibleLines: () => (this.#terminals ? (this.#visible() ?? this.#screen).visibleLines() : []),
      setLayout: (layout: LayoutModeValue) => this.#wm.setLayout(layout),
      openTerminal: () => this.#terminals?.open() ?? Promise.resolve(null),
      moveWaylandWindow: (windowId: string, outputId: string) =>
        this.#waylandTransfers.move(windowId, outputId),
      exportClipboard: (write?: (text: string) => Promise<void>) =>
        this.#compositor?.exportSelectionToHostClipboard(write) ??
        Promise.resolve({ ok: false as const, error: COMPOSITOR_UNAVAILABLE }),
      importClipboard: (text: string | null) => this.#compositor?.importHostClipboardText(text),
      snapshot: () => this.#snapshot(),
    }
  }

  #snapshot() {
    const compositor = this.#compositor
    const connection = compositor?.focusedConnectionGen ?? null
    const cursor = connection === null ? undefined : compositor?.getAppliedCursor(connection)
    const { engine } = this.#wm
    return {
      shell: this.options.mode,
      layout: this.#wm.layout,
      focusedId: engine.focusedId,
      windowIds: engine.windowIds,
      consoleInFront: this.#consoleInFront(),
      overviewOpen: engine.layers.some((layer) => layer.kind === LayerKind.Overview),
      cursorCss: cursor?.css ?? null,
      cursorHotspot: cursor ? { x: cursor.hotspotX, y: cursor.hotspotY } : null,
      imeEnabled: compositor?.imeActive ?? false,
      popupCount: compositor?.popupCount ?? 0,
      waylandSurfaces: compositor?.surfaceCount ?? 0,
      gpuBindings: compositor?.gpuBindingCount ?? 0,
    }
  }
}

export function createShellHost(options: ShellOptions, init?: PageHostInit) {
  return new PageHost(options, init)
}
