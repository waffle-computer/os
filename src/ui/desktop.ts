import { CompositorHost } from '../compositor/host'
import { FailedLoad } from '../session/load'
import { reloadPage } from '../session/reload'
import { SessionStart } from './session-start'
import { requiredLoad } from '../update/load'
import type { Session } from '../session/session'
import type { ShellReadiness } from '../session/shell-startup'
import { Phase, type State } from '../session/state'
import { describe } from '../session/storage'
import type { View } from '../terminal/terminal'
import {
  LayerKind,
  ShellMode,
  validateTitleBarHeight,
  WindowKind,
  type EngineInit,
  type KeyboardClient,
  type LayerEntry,
  type ShellModeValue,
  type WindowConfigure,
} from '../wm'
import { TouchKeys, type KeyTarget } from './accessory'
import { defaultPrompts } from './defaults'
import {
  ConfirmBar,
  type PromptPresentation,
  bindLiveConfirmations,
  LiveConfirm,
  Recovery,
  StatusLine,
  type ConfirmRequestOptions,
} from './index'
import { setController, type ShellController, type ShellSnapshot } from './controller'
import { EarlyField } from './early-field'
import { EarlyInput, type InputSink } from './early-input'
import { ConsoleUi } from './shell/console-mode'
import { DesktopUi } from './shell/desktop-mode'
import { resolveShellMode } from './shell/mode'
import { PowerMode, type PowerModeValue, type ShellUi, type ShellUiContext } from './shell/ui'
import { ShellWm, type ShellWmCallbacks } from './shell/wm'
import { openConsole, Terminals, type ConsoleOptions } from './terminals'
import { fitViewport } from './viewport'

export {
  desktopSnapshot,
  exportClipboard,
  importClipboard,
  openNewTerminal,
  setLayoutMode,
  visibleLines,
} from './controller'

const COMPOSITOR_UNAVAILABLE = 'Compositor unavailable'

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

/** The page elements the shell renders into (`index.html`). */
interface ShellElements {
  readonly main: HTMLElement
  readonly stage: HTMLElement
  readonly console: HTMLElement
  readonly touchKeys: HTMLElement
  readonly status: HTMLElement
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

/** Starts the shell in the mode `?shell=` asks for, else the last choice, else Desktop. */
export function desktop(): Promise<void> {
  return startShell(resolveShellMode(location.search, () => localStorage))
}

interface ShellOptions extends Pick<EngineInit, 'titleBarHeightPx'> {
  readonly prompts?: PromptPresentation
}

/** Starts Console mode or Desktop mode and boots the workspace. */
export async function startShell(
  mode: ShellModeValue,
  presentation: ShellOptions = {},
): Promise<void> {
  const { titleBarHeightPx } = presentation
  if (titleBarHeightPx !== undefined) validateTitleBarHeight(titleBarHeightPx)
  const elements: ShellElements = {
    main: document.querySelector<HTMLElement>('main')!,
    stage: document.querySelector<HTMLElement>('#desktop-stage')!,
    console: document.querySelector<HTMLElement>('#console')!,
    touchKeys: document.querySelector<HTMLElement>('#keys')!,
    status: document.querySelector<HTMLElement>('[role="status"]')!,
  }
  elements.main.dataset.shell = mode
  const mount = document.querySelector<HTMLElement>('#terminal')!
  const first = new EarlyInput()
  const field = new EarlyField(mount, first)
  field.focus()
  const toFirst: InputSink = (bytes) => first.write(bytes)
  let shell: Shell | undefined
  const options: ConsoleOptions = {
    session: () => shell?.session,
    standIn: () => (shell ? shell.consoleTyping : toFirst),
    controlChanged: (armed) => shell?.controlChanged(armed),
  }
  const setup = new AbortController()
  try {
    const console = await openConsole(mount, options)
    setup.signal.addEventListener('abort', () => console.dispose(), { once: true })
    shell = new Shell(mode, elements, console, { first, field }, presentation, setup.signal)
  } catch (error) {
    setup.abort()
    field.remove()
    delete elements.main.dataset.shell
    throw error
  }
  void shell.load()
}

/** What was typed before the console opened, and where. */
interface Typing {
  readonly first: EarlyInput
  readonly field: EarlyField
}

/**
 * The wiring both modes share: the session lifecycle, the compositor, terminal windows,
 * recovery banners and the window manager's effects. What differs is a `ShellUi`.
 */
class Shell implements ShellWmCallbacks {
  readonly #mode: ShellModeValue
  readonly #elements: ShellElements
  readonly #wm: ShellWm
  readonly #bar: ConfirmBar
  readonly #recovery: Recovery
  readonly #terminals: Terminals
  readonly #ui: ShellUi
  #closingPrompt = false
  readonly #keys: TouchKeys
  #session: Session | undefined
  readonly #startup = new SessionStart(
    (session) => this.#open(session),
    (detail, reload) => {
      this.#terminals.forgetFirst()
      if (!reload) return this.#recovery.unavailable(detail)
      this.#recovery.updated(detail, reload)
    },
    () => {
      this.#bar.cancelAll()
      return reloadPage()
    },
  )
  #compositor: CompositorHost | undefined
  #compositorGeneration = 0
  #activeBootId: number | undefined

  constructor(
    mode: ShellModeValue,
    elements: ShellElements,
    console: View,
    typing: Typing,
    { titleBarHeightPx, prompts = defaultPrompts }: ShellOptions,
    signal: AbortSignal,
  ) {
    this.#mode = mode
    this.#elements = elements
    this.#keys = new TouchKeys(elements.touchKeys, elements.main, () => this.#keyTarget())
    signal.addEventListener('abort', () => this.#keys.dispose(), { once: true })
    this.#wm = new ShellWm(
      elements.stage,
      elements.main,
      this.#keys,
      mode,
      this,
      signal,
      titleBarHeightPx,
    )
    this.#bar = new ConfirmBar({
      open: (id) => this.#wm.openLayer(confirmLayer(id)),
      close: (id) => this.#closePrompt(id),
    })
    const status = new StatusLine()
    prompts(
      {
        status,
        statusElement: elements.status,
        bar: this.#bar,
        parent: elements.main,
        before: elements.stage,
        keys: this.#wm.keys,
        pageKeys: true,
        onHide: () => {
          if (document.activeElement === document.body) this.#restoreFocus()
        },
      },
      signal,
    )
    this.#recovery = new Recovery(this.#bar, status, {
      isCurrent: (state) => this.#session?.state === state,
      reload: (state) => void this.#session?.reloadUpdate(state),
      reopen: () => this.#reopen(),
      eraseWorkspace: () => this.#eraseWorkspace(),
      startFresh: () => this.#startFresh(),
      settleFailedReset: (retry) => this.#settleFailedReset(retry),
      report: (message) => this.#report(message),
    })
    this.#terminals = new Terminals(console, {
      first: typing.first,
      wm: this.#wm,
      session: () => this.#session,
      consoleInFront: () => this.#ui.consoleInFront(),
      controlChanged: (armed) => this.controlChanged(armed),
      shellChanged: (readiness) => this.#shellChanged(readiness),
      refused: (message) => {
        console.notice(message)
        this.#recovery.notice(message)
      },
      noneOpened: () => this.#ui.errorShown(),
      report: (message) => this.#report(message),
    })
    const context: ShellUiContext = {
      main: elements.main,
      stage: elements.stage,
      console: elements.console,
      touchKeys: elements.touchKeys,
      wm: this.#wm,
      terminals: this.#terminals,
      bar: this.#bar,
      signal,
      newTerminal: () => this.#terminals.open(),
      confirmClipboard: () => void this.#compositor?.confirmPendingClipboardExport(),
      power: (powerMode, confirm) => void this.#power(powerMode, confirm),
    }
    this.#ui = mode === ShellMode.Console ? new ConsoleUi(context) : new DesktopUi(context)
    status.subscribe(({ text, titleSuffix }) => {
      document.title = titleSuffix ? `Waffle OS · ${titleSuffix}` : 'Waffle OS'
      this.#ui.status(text)
    }, signal)
    const { frame } = this.#wm.engine
    frame.subscribe(() => this.#renderKeys(), signal)
    this.#renderKeys()
    fitViewport(elements, () => this.#fit())
    setController(this.#controller())
    typing.field.handTo(console)
  }

  get session(): Session | undefined {
    return this.#session
  }

  /** Where typing on the console goes while it stands in for a shell with no terminal yet. */
  get consoleTyping(): InputSink | undefined {
    return this.#terminals.consoleTyping
  }

  controlChanged(armed: boolean): void {
    this.#keys.controlChanged(armed)
  }

  /** Loads the session module, then boots; a failure offers a retry in the confirm bar. */
  async load(): Promise<void> {
    if (this.#session) return
    this.#bar.cancelAll()
    this.#awaitShell()
    await this.#startup.open()
  }

  #open(session: Session): void {
    this.#session = session
    const { columns, rows } = this.#terminals.console.geometry()
    session.resize(columns, rows)
    session.output = this.#terminals.console.write
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) void session.checkpoint()
    })
    this.#connect(session)
    void session.open()
  }

  configure(configure: WindowConfigure): void {
    this.#compositor?.handleWindowConfigure(configure)
  }

  focusChanged(focusedId: string | null): void {
    this.#compositor?.handleWindowFocusChanged(focusedId)
    if (focusedId === null) this.#ui.focusCleared()
    else this.#terminals.focus(focusedId)
    this.#terminals.checkShell()
  }

  focusRefreshed(focusedId: string): void {
    const { main } = this.#elements
    const { activeElement, body } = main.ownerDocument
    if (
      this.#closingPrompt &&
      activeElement &&
      activeElement !== body &&
      !main.contains(activeElement)
    )
      return
    this.#restoreDomFocus(focusedId)
  }

  /** Isolate the layer's automatic refresh from deliberate focus commands. */
  #closePrompt(id: string): void {
    this.#wm.engine.afterRun(() => {
      this.#closingPrompt = true
      try {
        this.#wm.closeLayer(id)
      } finally {
        this.#closingPrompt = false
      }
    })
  }

  closeRequested(id: string): void {
    if (this.#compositor?.handleWindowCloseRequested(id)) return
    if (this.#terminals.has(id)) void this.#terminals.close(id)
  }

  layerDismissed(layer: LayerEntry): void {
    if (layer.kind === LayerKind.Confirm) {
      this.#bar.handleLayerDismissed(layer.id)
      return
    }
    if (this.#ui.layerDismissed(layer)) return
    this.#compositor?.handleLayerDismissed(layer)
  }

  layoutApplied(): void {
    this.#compositor?.handleLayoutReported()
  }

  windowHeld(id: string | null): void {
    this.#compositor?.handleWindowHeld(id)
  }

  newTerminal(): void {
    this.#ui.newTerminal()
  }

  toggleConsole(): void {
    this.#ui.toggleConsole()
  }

  toggleOverview(): boolean {
    return this.#ui.toggleOverview()
  }

  keyboard(): KeyboardClient | null {
    const host = this.#compositor
    if (!host) return null
    return {
      acceptsInput: (target) => host.acceptsInput(target),
      keyDown: (event) => host.handleKeyDown(event),
      keyUp: (event) => host.handleKeyUp(event),
      blur: () => host.handleBlur(),
    }
  }

  #connect(session: Session): void {
    session.observeLoad = requiredLoad
    bindLiveConfirmations(session, this.#bar)
    session.onPrimaryExited = () => {
      this.#terminals.consoleExited()
      this.#ui.consoleExited()
    }
    session.onOutputError = (error) => this.#report(describe(error))
    session.onSaveError = (message) => this.#report(message)
    session.onStopping = async () => this.#stopping()
    session.onChange = (state) => this.#changed(state)
  }

  #changed(state: State): void {
    if (state.closing) {
      this.#recovery.cancel()
      return
    }
    if (state.phase === Phase.Booting) {
      this.#activeBootId = undefined
      this.#terminals.console.clear()
      this.#awaitShell(state)
      if (document.activeElement === document.body) this.#restoreFocus()
      return
    }
    if (state.phase !== Phase.Ready) this.#terminals.forgetFirst()
    if (state.phase === Phase.Resetting) {
      this.#activeBootId = undefined
      this.#bar.cancelAll()
      this.#ui.stopped()
      this.#terminals.console.clear()
      this.#recovery.resetting()
      return
    }
    if (state.phase !== Phase.Ready) {
      this.#activeBootId = undefined
      this.#stopCompositor()
      this.#ui.stopped()
      this.#recovery.render(state)
      return
    }
    // `onChange(Ready)` fires again for the same boot (save errors); only a new boot opens.
    if (state.bootId === this.#activeBootId) {
      this.#recovery.live(state, this.#terminals.shell)
      return
    }
    this.#activeBootId = state.bootId
    this.#terminals.newBoot(state.bootId)
    this.#recovery.live(state, this.#terminals.shell)
    this.#recovery.opened(state)
    void this.#startCompositor()
    this.#ui.booted()
  }

  /** A shell is on its way: typing waits for it from here on. */
  #awaitShell(state?: State): void {
    this.#terminals.awaitFirst()
    this.#recovery.booting(state)
  }

  /** "Ready" is for the user: the terminal in view takes typing, not only has the system booted. */
  #shellChanged(readiness: ShellReadiness): void {
    const session = this.#session
    if (!session) return
    this.#ui.shellChanged(readiness)
    this.#recovery.live(session.state, readiness)
  }

  #stopping(): void {
    this.#activeBootId = undefined
    this.#terminals.forgetFirst()
    this.#recovery.cancel()
    this.#bar.cancelAll()
    this.#stopCompositor()
    this.#terminals.disposeWindows()
    this.#ui.stopped()
  }

  async #startCompositor(): Promise<void> {
    const session = this.#session
    if (!session || this.#compositor || !isLive(session.state)) return
    const generation = ++this.#compositorGeneration
    try {
      const wayland = await session.openWayland()
      if (generation !== this.#compositorGeneration || !isLive(session.state)) return
      this.#compositor = new CompositorHost({
        container: this.#elements.stage,
        overlayRoot: this.#elements.main,
        wm: this.#wm.compositorPort,
        wayland,
        onClipboardStatus: (message) => this.#ui.visibleView().notice(message),
        onClipboardPending: (pending) => this.#ui.setPendingClipboard(pending),
        onError: (message) => this.#report(message),
        onTextFieldKnown: () => this.#renderKeys(),
      })
    } catch (error) {
      await this.#liveFailure(session, generation, error)
    }
  }

  async #liveFailure(session: Session, generation: number, error: unknown): Promise<void> {
    // Worker errors and closed listeners have no attributable module failure.
    if (!(error instanceof FailedLoad) || !(await error.verified)) return
    if (session !== this.#session || generation !== this.#compositorGeneration) return
    if (!isLive(session.state) || session.state.bootId !== this.#activeBootId) return
    this.#recovery.offer(session, describe(error.error))
  }

  #stopCompositor(): void {
    this.#compositorGeneration++
    this.#compositor?.dispose()
    this.#compositor = undefined
    this.#ui.setPendingClipboard(false)
  }

  #reopen(): void {
    const session = this.#session
    if (!session) {
      void this.load()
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
    this.#terminals.console.clear()
    this.#awaitShell()
    this.#terminals.console.focus()
  }

  async #settleFailedReset(retry: boolean): Promise<void> {
    const session = this.#session
    if (!session) return
    if (retry) await session.resetHome()
    else await session.close()
  }

  async #power(mode: PowerModeValue, confirm: boolean): Promise<void> {
    const session = this.#session
    if (!session || !isLive(session.state)) return
    if (confirm && this.#wm.hasWindows(WindowKind.Wayland)) {
      const accepted = await this.#bar.request(POWER_CONFIRM[mode]).catch(() => false)
      if (!accepted) return
    }
    await session.requestPowerAction(mode)
  }

  #renderKeys(): void {
    const frame = this.#wm.engine.frame.get()
    const { focusedId } = frame
    const held = focusedId !== null && Boolean(this.#compositor?.awaitsTextField(focusedId))
    this.#keys.render(frame, held)
  }

  /** What the touch keys type into. */
  #keyTarget(): KeyTarget {
    if (this.#ui.consoleInFront()) return this.#terminals.console
    return this.#terminals.keyTarget(this.#wm.engine.focusedId)
  }

  /** Errors go to the console, which the mode makes visible. */
  #report(message: string): void {
    this.#terminals.console.notice(message)
    this.#ui.errorShown()
  }

  #restoreDomFocus(id: string): void {
    if (this.#terminals.focus(id)) return
    this.#compositor?.restoreWindowDomFocus(id)
  }

  /** The confirm bar closed: focus returns to the focused window, else the console in front. */
  #restoreFocus(): void {
    const focused = this.#wm.engine.focusedId
    if (focused !== null) {
      this.#restoreDomFocus(focused)
      return
    }
    if (this.#ui.consoleInFront()) this.#terminals.console.focus()
  }

  /** The windows are drawn at the new size in the same frame as the page around them. */
  #fit(): void {
    this.#wm.updateViewport()
    this.#wm.engine.frame.flush()
    this.#compositor?.updateOutput({
      width: Math.max(1, Math.round(window.innerWidth)),
      height: Math.max(1, Math.round(window.innerHeight)),
      scale: Math.max(1, window.devicePixelRatio || 1),
    })
  }

  #controller(): ShellController {
    return {
      visibleLines: () => this.#ui.visibleView().visibleLines(),
      setLayout: (layout) => this.#wm.setLayout(layout),
      openTerminal: () => this.#terminals.open(),
      exportClipboard: (write) =>
        this.#compositor?.exportSelectionToHostClipboard(write) ??
        Promise.resolve({ ok: false, error: COMPOSITOR_UNAVAILABLE }),
      importClipboard: (text) => this.#compositor?.importHostClipboardText(text),
      snapshot: () => this.#snapshot(),
    }
  }

  #snapshot(): ShellSnapshot {
    const compositor = this.#compositor
    const connection = compositor?.focusedConnectionGen ?? null
    const cursor = connection === null ? undefined : compositor?.getAppliedCursor(connection)
    const { engine } = this.#wm
    return {
      shell: this.#mode,
      layout: this.#wm.layout,
      focusedId: engine.focusedId,
      windowIds: engine.windowIds,
      consoleInFront: this.#ui.consoleInFront(),
      consoleOpen: engine.layers.some((layer) => layer.kind === LayerKind.ConsolePanel),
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
