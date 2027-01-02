import { BootCommands } from './desktop-commands'
import { PageLoad } from '../../scripts/update-contract'
import { CompositorHost } from '../compositor/host'
import { FailedLoad } from '../session/load'
import type { MirrorSet, Session } from '../session/session'
import { describe, Phase } from '../session/state'
import type { ByteOutput } from '../session/terminal-display'
import type { HostedKeys } from '../shortcuts'
import { requiredLoad } from '../update/load'
import {
  FormFactor,
  LayerKind,
  MAIN_OUTPUT,
  validateTitleBarHeight,
  WindowKind,
  type CardLookValue,
  type KeyboardClient,
  type LayerEntry,
  type OutputDrop,
  type WindowConfigure,
} from '../wm'
import type { KeyTarget } from './accessory'
import { confirmLayers, presentWindows } from './desktop-presentation'
import type { DesktopParts } from './host'
import { DesktopUi } from './shell/desktop-mode'
import {
  mayTakeFocus,
  type DesktopPresentation,
  type ShellUi,
  type ShellUiContext,
} from './shell/ui'
import { ShellWm, type ShellWmCallbacks } from './shell/wm'
import type { Stage, StageBinding, StageContext } from './stage'
import { SystemLog } from './system-log'
import { Terminals } from './terminals'
import { WaylandTransfers } from './wayland-transfer'

export interface DesktopOptions {
  readonly titleBarHeightPx?: number
  readonly cardLook?: CardLookValue
  onCardLookChange?(look: CardLookValue): void
}

/** The output and its clients live for the page. Only controls belong to an attachment. */
export class DesktopStage implements Stage<DesktopParts>, ShellWmCallbacks {
  readonly wm: ShellWm
  readonly terminals: Terminals
  readonly waylandTransfers: WaylandTransfers
  readonly layers
  #ui?: ShellUi
  #log?: SystemLog
  #bootId?: number
  #commands?: BootCommands
  #following: ShellUiContext['following']
  #compositor?: CompositorHost
  #compositorGeneration = 0

  constructor(
    private readonly page: StageContext,
    private readonly presentation: DesktopPresentation | undefined,
    private readonly options: DesktopOptions,
  ) {
    const { roots, signal, styles } = page
    const { titleBarHeightPx, cardLook } = options
    if (titleBarHeightPx !== undefined) validateTitleBarHeight(titleBarHeightPx)
    this.wm = new ShellWm(roots.stage, this, signal, titleBarHeightPx)
    this.wm.setNewTerminalAvailable(false)
    if (cardLook) this.wm.views.setCardLook(cardLook)
    this.layers = confirmLayers(this.wm)
    this.waylandTransfers = new WaylandTransfers(this.wm, () => this.#compositor)
    this.terminals = new Terminals({
      wm: this.wm,
      styles,
      consoleMount: roots.terminal,
      document: roots.terminal.ownerDocument,
      binding: () => page.binding()?.signal,
      hasPrompt: () => page.bar.visible,
      inputEnabled: () => page.enabled(),
      session: () => page.session(),
      controlChanged: () => page.controlChanged(),
      shellChanged: (readiness) => {
        this.#notify((ui) => ui.shellChanged(readiness))
        page.shellChanged(readiness)
      },
      refused: (message) => {
        this.#log?.notice(message)
        page.notice(message)
      },
      downloadFailed: (message) => page.notice(message, { untilShell: true }),
      report: (message) => page.report(message),
    })
  }

  get compositor() {
    return this.#compositor
  }

  get shell() {
    return this.terminals.shell
  }

  present(binding: StageBinding, parts: DesktopParts): HostedKeys {
    const { wm, page, presentation } = this
    const { signal } = binding
    const controls = presentation?.parts(wm, page.roots.main)
    const resolved = controls ? { ...parts, ...controls } : parts
    presentWindows(wm, page, binding, resolved)
    const context = this.#context(binding, resolved)
    const ui = presentation ? presentation.mount(context) : new DesktopUi(context)
    signal.throwIfAborted()
    this.#ui = ui
    this.#commands?.present(signal)
    signal.addEventListener(
      'abort',
      () => {
        if (this.#ui === ui) this.#ui = undefined
      },
      { once: true },
    )
    if (context.following) ui.following(context.following.mirrors)
    page.status.subscribe(
      ({ text, booting }) => this.#notify((view) => view.status(text, booting)),
      signal,
    )
    wm.engine.frame.subscribe(() => this.#renderKeys(binding), signal)
    this.#renderKeys(binding)
    return wm.keys
  }

  /** A presenter may replace itself before throwing, even with the same UI object. */
  #notify(update: (ui: ShellUi) => void): void {
    const binding = this.page.binding()
    if (!binding || binding.signal.aborted || !this.#ui) return
    try {
      update(this.#ui)
    } catch (error) {
      if (!binding.signal.aborted) binding.fail(error)
    }
  }

  #context(binding: StageBinding, parts: DesktopParts): ShellUiContext {
    const { page, wm, terminals } = this
    const { roots } = page
    const { signal } = binding
    return {
      parts,
      following: this.#following,
      readiness: this.#following || this.#bootId !== undefined ? this.shell : undefined,
      status: page.status.get().text,
      pendingClipboard: this.#compositor?.hasPendingClipboardExport,
      onCardLookChange: (look) => {
        if (!signal.aborted) this.options.onCardLookChange?.(look)
      },
      active: () => binding.enabled && !signal.aborted,
      fail: (error) => binding.fail(error),
      main: roots.main,
      stage: roots.stage,
      console: roots.console,
      touchKeys: binding.slots.touchKeys,
      wm,
      terminals,
      waylandTransfers: this.waylandTransfers,
      bar: page.bar,
      signal,
      session: () => (signal.aborted ? undefined : this.#localSession()),
      commands: () => (signal.aborted ? undefined : this.#commands?.commands),
      setTerminalAppearance: (appearance) => {
        if (!signal.aborted) page.setTerminalAppearance(appearance)
      },
      restoreFocus: () => {
        if (!signal.aborted && page.enabled()) this.restoreFocus()
      },
      newTerminal: (output, pending) => {
        if (signal.aborted || !this.#localSession()?.canRequestTerminal)
          return Promise.resolve(null)
        if (!this.presentation) return this.openTerminal(output)
        return terminals.open(output, pending)
      },
      confirmClipboard: () => {
        if (!signal.aborted) void this.#compositor?.confirmPendingClipboardExport()
      },
      power: (mode, confirm) => {
        if (!signal.aborted) page.power(mode, confirm && wm.hasWindows(WindowKind.Wayland))
      },
    }
  }

  #localSession(): Session | undefined {
    const session = this.page.session()
    if (session?.state.phase !== Phase.Ready || session.state.closing) return
    if (this.#bootId !== undefined && session.state.bootId === this.#bootId) return session
  }

  /** Show system messages and take typing while the renderer prepares the first window. */
  async open(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const { roots, styles } = this.page
    this.#log = new SystemLog(roots.terminal, styles, () => this.page.restoreFocus())
    this.awaitFirst()
    this.page.restoreFocus()
    await requiredLoad(PageLoad.DesktopTerminal, () => this.terminals.prepare(signal), signal)
  }

  get output(): ByteOutput {
    return this.#log!
  }

  readonly prepareFirstShell = (signal: AbortSignal) => this.terminals.prepareFirstShell(signal)

  clear(): void {
    this.#log?.clear()
  }

  visibleLines(): readonly string[] {
    const view = this.terminals.visible(this.wm.engine.focusedId)
    return (view ?? this.#log)?.visibleLines() ?? []
  }

  notice(message: string): boolean {
    if (!this.#log || this.#following) return false
    this.#log.notice(message)
    return this.#bootId === undefined && !this.#ui?.coversSystemLog
  }

  awaitFirst(): void {
    this.terminals.awaitFirst()
  }

  setNewTerminalAvailable(available: boolean): void {
    this.wm.setNewTerminalAvailable(available)
  }

  booted(bootId: number): void {
    this.#bootId = bootId
    this.terminals.newBoot(bootId)
    this.#beginCommands()
    void this.#startCompositor()
    // A presenter can hand off the early field before hiding the log. Admission belongs
    // to this boot even if there is no presenter, or it retires during the handoff.
    let admitted = false
    const admit = () => {
      if (admitted || this.#bootId !== bootId) return
      admitted = true
      void this.terminals.openFirst()
    }
    try {
      this.#notify((ui) => ui.booted(admit))
    } finally {
      admit()
    }
  }

  #beginCommands() {
    this.#commands?.dispose()
    this.#commands = new BootCommands(
      this.page,
      this.wm,
      this.terminals,
      () => this.#localSession(),
      !this.presentation,
    )
  }

  openTerminal(output?: string) {
    return this.#commands?.newTerminal(output) ?? Promise.resolve(null)
  }

  follow(mirrors: MirrorSet | undefined): void {
    if (!this.#following) this.#beginCommands()
    this.#following = { mirrors }
    this.terminals.follow(mirrors)
    this.#notify((ui) => ui.following(mirrors))
    this.terminals.checkShell()
  }

  stopped(): void {
    this.#bootId = undefined
    this.#commands?.dispose()
    this.#commands = undefined
    this.terminals.forgetFirst()
    this.#stopCompositor()
    if (this.#following) this.terminals.leaveFollowing()
    else this.terminals.disposeWindows()
    this.#following = undefined
    // A follower may become the local boot before any grant has used the prepared terminal.
    const phase = this.page.session()?.state.phase
    if (phase !== Phase.Following && phase !== Phase.Booting) this.terminals.discardPrepared()
    this.#notify((ui) => ui.stopped())
  }

  dispose(): void {
    this.#commands?.dispose()
    this.#stopCompositor()
    if (this.#following) this.terminals.leaveFollowing()
    this.terminals.dispose()
    this.#log?.dispose()
  }

  async #startCompositor(): Promise<void> {
    const session = this.#localSession()
    if (!session || this.#compositor) return
    const generation = ++this.#compositorGeneration
    const current = () =>
      generation === this.#compositorGeneration && session === this.#localSession()
    try {
      const wayland = await session.openWayland()
      if (!current()) return
      this.#compositor = new CompositorHost({
        container: this.page.roots.stage,
        overlayRoot: this.page.roots.main,
        wm: this.wm.compositorPort,
        wayland,
        inputEnabled: this.page.enabled(),
        onClipboardStatus: (message) => {
          if (current()) this.page.status.announce(message)
        },
        onClipboardPending: (pending) => {
          if (current()) this.#notify((ui) => ui.setPendingClipboard(pending))
        },
        onError: (message) => {
          if (current()) this.page.report(message)
        },
        onTextFieldKnown: () => {
          if (current()) this.#renderKeys()
        },
      })
    } catch (error) {
      await this.#liveFailure(session, generation, error)
    }
  }

  async #liveFailure(session: Session, generation: number, error: unknown): Promise<void> {
    const load = error instanceof FailedLoad ? error : undefined
    const updated = load && (await load.late)
    if (generation !== this.#compositorGeneration || session !== this.#localSession()) return
    if (updated) return this.page.offerUpdate(session, describe(load.error))
    this.page.report(describe(load ? load.error : error))
  }

  #stopCompositor(): void {
    this.#compositorGeneration++
    this.#compositor?.dispose()
    this.#compositor = undefined
    this.#notify((ui) => ui.setPendingClipboard(false))
  }

  setInputEnabled(enabled: boolean): void {
    this.terminals.setInputEnabled(enabled)
    this.#compositor?.setInputEnabled(enabled)
  }

  #renderKeys(binding = this.page.binding()): void {
    if (!binding || binding.signal.aborted) return
    const frame = this.wm.engine.frame.get()
    const { focusedId } = frame
    const local = focusedId === null || frame.windows.get(focusedId)?.output === MAIN_OUTPUT
    const held = focusedId !== null && Boolean(this.#compositor?.awaitsTextField(focusedId))
    const overview = frame.layers.some((layer) => layer.kind === LayerKind.Overview)
    binding.keys.render({
      available: local && frame.keysVisible,
      held: local && held,
      suspended: overview,
    })
  }

  keyTarget(): KeyTarget | undefined {
    if (!this.#following && this.#bootId === undefined && !this.terminals.first) return
    return this.terminals.keyTarget(this.wm.engine.focusedId)
  }

  restoreFocus(): void {
    if (this.#following) return this.terminals.restoreMirrorFocus()
    const focused = this.wm.engine.focusedId
    if (focused !== null) return this.#restoreDomFocus(focused)
    this.terminals.focusStage()
  }

  #restoreDomFocus(id: string): void {
    if (!this.page.enabled() || this.terminals.focus(id)) return
    if (this.wm.engine.get(id)?.kind === WindowKind.App) return this.#ui?.focusChanged?.(id, true)
    this.#compositor?.restoreWindowDomFocus(id)
  }

  #mayTakeFocus(id: string | null, explicit: boolean): boolean {
    const doc = id === null ? undefined : this.wm.views.mountOf(id)?.ownerDocument
    // Returning focus across documents can take the keyboard from a popup's next action.
    if (!explicit && doc && this.wm.views.layerElements.focusedElsewhere(doc)) return false
    if (this.#following) return this.terminals.canFocus(doc, explicit)
    return explicit || mayTakeFocus(this.page.roots, doc)
  }

  focusChanged(id: string | null, explicit: boolean): void {
    const takeFocus = this.#mayTakeFocus(id, explicit)
    this.#compositor?.handleWindowFocusChanged(id, takeFocus)
    if (id !== null) this.terminals.focus(id, takeFocus)
    this.#ui?.focusChanged?.(id, takeFocus)
    this.terminals.checkShell()
  }

  focusRefreshed(id: string, explicit: boolean): void {
    if (this.#mayTakeFocus(id, explicit)) this.#restoreDomFocus(id)
  }

  configure(configure: WindowConfigure): void {
    this.#compositor?.handleWindowConfigure(configure)
  }

  closeRequested(id: string): void {
    if (this.wm.engine.get(id)?.kind === WindowKind.App) return this.#ui?.closeRequested?.(id)
    if (this.#compositor?.handleWindowCloseRequested(id)) return
    if (this.terminals.has(id)) void this.terminals.close(id)
  }

  layerDismissed(layer: LayerEntry): void {
    if (layer.kind === LayerKind.Confirm) {
      this.page.bar.handleLayerDismissed(layer.id)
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
    return this.terminals.transfers.available(id, mount)
  }

  outputDrop(drop: OutputDrop): void {
    this.terminals.transfers.drop(drop)
  }

  newTerminal(output: string): void {
    if (this.#localSession()?.canRequestTerminal) this.#ui?.newTerminal(output)
  }

  toggleOverview(): boolean {
    return this.#ui?.toggleOverview() ?? false
  }

  keyboard(): KeyboardClient | null {
    const host = this.#compositor
    if (!host || !this.page.enabled()) return null
    return host.keyboard
  }

  mobile(): boolean {
    return this.wm.engine.frame.get().outputs.get(MAIN_OUTPUT)?.formFactor === FormFactor.Mobile
  }

  fit(): void {
    this.wm.updateViewport(this.page.binding()?.keys)
    this.wm.engine.frame.flush()
    this.#compositor?.updateOutput({
      width: Math.max(1, Math.round(window.innerWidth)),
      height: Math.max(1, Math.round(window.innerHeight)),
      scale: Math.max(1, window.devicePixelRatio || 1),
    })
  }
}
