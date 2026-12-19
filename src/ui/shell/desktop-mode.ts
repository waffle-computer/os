import { ShellReadiness } from '../../session/shell-startup'
import {
  MAIN_OUTPUT,
  OVERVIEW_LAYER,
  Presentation,
  WindowStateKey,
  type CardLookValue,
  type LayerEntry,
  type OutputView,
  type WmFrame,
} from '../../wm'
import { storedCardLook } from './card-look'
import { ConsolePanel } from './console-panel'
import { Launcher } from './launcher'
import { TopBar } from './top-bar'
import type { StoredChoice } from './stored-choice'
import { mayTakeFocus, PowerMode, type ShellUi, type ShellUiContext } from './ui'

function emptyHint(doc: Document, newTerminal: () => void, signal: AbortSignal): HTMLElement {
  const hint = doc.createElement('div')
  hint.className = 'wos-desktop-hint'
  hint.hidden = true
  const text = doc.createElement('p')
  text.textContent = 'No windows open'
  const open = doc.createElement('button')
  open.type = 'button'
  open.className = 'wos-btn'
  open.textContent = 'New terminal'
  open.addEventListener(
    'click',
    () => {
      // The button is done: keys pressed from here on are for the terminal that is opening.
      open.blur()
      newTerminal()
    },
    { signal },
  )
  hint.append(text, open)
  return hint
}

/**
 * Desktop mode: a top bar and launcher above real terminal windows. `/dev/console` fills the
 * stage until Terminal 1 opens, then moves into a drop-down panel; closing the last window leaves
 * the desktop up.
 */
export class DesktopUi implements ShellUi {
  readonly #ctx: ShellUiContext
  readonly #topBar: TopBar
  readonly #launcher: Launcher
  readonly #panel: ConsolePanel
  readonly #hint: HTMLElement
  readonly #cardLook: StoredChoice<CardLookValue>
  /** The boot is live, so the windows have the stage. */
  #live = false
  /** Until the terminal in view takes typing, the top bar shows the status in place of its name. */
  #showsStatus = true

  constructor(ctx: ShellUiContext) {
    const { wm, signal } = ctx
    signal.throwIfAborted()
    const doc = ctx.main.ownerDocument
    this.#ctx = ctx
    this.#topBar = new TopBar(
      doc,
      {
        toggleLauncher: () => this.#launcher.toggle(),
        newTerminal: () => this.newTerminal(),
        toggleConsole: () => this.toggleConsole(),
        setLayout: (layout) => wm.setLayout(layout),
        confirmClipboard: () => ctx.confirmClipboard(),
        exitFullscreen: (id) => wm.toggleState(id, WindowStateKey.Fullscreen),
        toggleOverview: () => this.toggleOverview(),
      },
      wm.keys,
      signal,
    )
    this.#launcher = new Launcher(
      doc,
      wm,
      {
        newTerminal: () => void ctx.newTerminal(),
        toggleConsole: () => this.toggleConsole(),
        setLayout: (layout) => wm.setLayout(layout),
        setCardLook: (look) => this.#setCardLook(look),
        reboot: () => ctx.power(PowerMode.Reboot, true),
        powerOff: () => ctx.power(PowerMode.PowerOff, true),
        openChanged: (open) => this.#launcherChanged(open),
      },
      signal,
    )
    this.#cardLook = storedCardLook(() => doc.defaultView!.localStorage)
    this.#showCardLook(this.#cardLook.read())
    this.#launcher.registerToggle(this.#topBar.launcherButton)
    this.#panel = new ConsolePanel(ctx.console, wm, ctx.terminals.console, signal, () =>
      ctx.terminals.consoleMoved(),
    )
    this.#panel.registerControl(this.#topBar.consoleButton)
    this.#panel.registerControl(ctx.touchKeys)
    this.#hint = emptyHint(doc, () => this.newTerminal(), signal)
    const { formFactor } = ctx.main.dataset
    signal.addEventListener(
      'abort',
      () => {
        this.#hint.remove()
        if (formFactor === undefined) delete ctx.main.dataset.formFactor
        else ctx.main.dataset.formFactor = formFactor
      },
      { once: true },
    )
    ctx.main.prepend(this.#topBar.element)
    ctx.main.append(this.#launcher.element)
    ctx.stage.prepend(this.#hint)
    wm.engine.frame.subscribe((frame) => this.#render(frame), signal)
    this.#render(wm.engine.frame.get())
  }

  /**
   * Terminal 1's window opens at once and takes the keyboard, and what was typed on the console
   * for it, while its terminal starts; the console moves into its panel.
   */
  booted(admit: () => void): void {
    if (this.#ctx.signal.aborted) return
    // Live first, so the status is Terminal 1's from the start; the console lets go of the
    // keyboard last, so an open phone keyboard stays up.
    this.#setLive(true)
    admit()
    this.#panel.toPanel()
  }

  resume(readiness: ShellReadiness): void {
    if (this.#ctx.signal.aborted) return
    this.#setLive(true)
    this.shellChanged(readiness)
    this.#panel.toPanel()
  }

  shellChanged(readiness: ShellReadiness): void {
    if (this.#ctx.signal.aborted) return
    this.#showsStatus = readiness === ShellReadiness.Starting
    if (!this.#showsStatus) this.#topBar.setStatus('')
  }

  /** The console takes the stage back, so boot output and recovery stay in view. */
  stopped(): void {
    if (this.#ctx.signal.aborted) return
    this.#showsStatus = true
    this.#setLive(false)
    this.#launcher.hide()
    if (!this.#ctx.signal.aborted) this.#ctx.wm.closeLayer(OVERVIEW_LAYER.id)
    this.#panel.toStage()
  }

  status(text: string): void {
    if (!this.#ctx.signal.aborted && this.#showsStatus) this.#topBar.setStatus(text)
  }

  /** The console comes forward over the launcher, which closes first. */
  errorShown(takeFocus = true): void {
    if (this.#ctx.signal.aborted || !this.#live) return
    this.#launcher.hide()
    this.#panel.show(takeFocus)
  }

  toggleConsole(): void {
    if (this.#ctx.signal.aborted || !this.#live) return
    this.#launcher.hide()
    this.#panel.toggle()
  }

  /** The launcher closes first, so the new terminal takes focus. */
  newTerminal(): void {
    this.#launcher.hide()
    if (!this.#ctx.signal.aborted) void this.#ctx.newTerminal()
  }

  /**
   * The overview comes forward over the launcher and the console panel, which close first. It
   * belongs to a live shell's windows, like the console panel.
   */
  toggleOverview(): boolean {
    if (this.#ctx.signal.aborted || !this.#live) return false
    const output = this.#ctx.wm.engine.frame.get().outputs.get(MAIN_OUTPUT)
    if (output?.presentation !== Presentation.Single) return false
    this.#launcher.hide()
    this.#panel.hide()
    return !this.#ctx.signal.aborted && this.#ctx.wm.toggleOverview()
  }

  layerDismissed(layer: LayerEntry): boolean {
    if (layer === this.#panel.layer) {
      this.#panel.dismissed()
      return true
    }
    if (layer !== this.#launcher.layer) return false
    this.#launcher.dismissed()
    return true
  }

  focusCleared(): void {}

  consoleInFront(): boolean {
    return !this.#live || this.#panel.open
  }

  setPendingClipboard(pending: boolean): void {
    if (!this.#ctx.signal.aborted) this.#topBar.setPendingClipboard(pending)
  }

  #setCardLook(look: CardLookValue): void {
    this.#cardLook.remember(look)
    this.#showCardLook(look)
  }

  #showCardLook(look: CardLookValue): void {
    this.#launcher.setCardLook(look)
    this.#ctx.wm.setCardLook(look)
  }

  /** Closed over a console that is holding typing, the launcher gives the keyboard back to it. */
  #launcherChanged(open: boolean): void {
    const { terminals } = this.#ctx
    this.#topBar.setLauncherOpen(open)
    if (!open && terminals.first && mayTakeFocus(this.#ctx)) terminals.console.focus()
  }

  #setLive(live: boolean): void {
    this.#live = live
    this.#topBar.setLive(live)
    this.#launcher.setLive(live)
    this.#render(this.#ctx.wm.engine.frame.get())
  }

  #render(frame: WmFrame): void {
    this.#topBar.render(frame)
    const output = frame.outputs.get(MAIN_OUTPUT)
    if (output) this.#renderOutput(output)
    this.#hint.hidden = !this.#live || frame.windows.size > 0
  }

  #renderOutput({ layout, presentation, formFactor }: OutputView): void {
    this.#launcher.setLayout(layout)
    this.#launcher.setPhone(presentation === Presentation.Single)
    const { dataset } = this.#ctx.main
    if (dataset.formFactor !== formFactor) dataset.formFactor = formFactor
  }
}
