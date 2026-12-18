import { ShellReadiness } from '../../session/shell-startup'
import type { View } from '../../terminal/terminal'
import {
  MAIN_OUTPUT,
  OVERVIEW_LAYER,
  Presentation,
  WindowStateKey,
  type LayerEntry,
  type WmFrame,
} from '../../wm'
import { CONSOLE_PANEL_LAYER, ConsolePanel } from './console-panel'
import { LAUNCHER_LAYER, Launcher } from './launcher'
import { TopBar } from './top-bar'
import { PowerMode, type ShellUi, type ShellUiContext } from './ui'

const CONSOLE_ENDED = 'Console session ended'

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
  /** The boot is live, so the windows have the stage. */
  #live = false
  /** Until the terminal in view takes typing, the top bar shows the status in place of its name. */
  #showsStatus = true
  /** Counts boots and stops, so a stopped boot's late Terminal 1 never settles a newer one. */
  #bootGeneration = 0

  constructor(ctx: ShellUiContext) {
    const { wm, signal } = ctx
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
        reboot: () => ctx.power(PowerMode.Reboot, true),
        powerOff: () => ctx.power(PowerMode.PowerOff, true),
        openChanged: (open) => this.#launcherChanged(open),
      },
      signal,
    )
    this.#launcher.registerToggle(this.#topBar.launcherButton)
    this.#panel = new ConsolePanel(ctx.console, wm, ctx.terminals.console, signal, () =>
      ctx.terminals.consoleMoved(),
    )
    this.#panel.registerToggle(this.#topBar.consoleButton)
    this.#hint = emptyHint(doc, () => this.newTerminal(), signal)
    ctx.main.prepend(this.#topBar.element)
    ctx.main.append(this.#launcher.element)
    ctx.stage.prepend(this.#hint)
    wm.engine.frame.subscribe((frame) => this.#render(frame), signal)
    this.#render(wm.engine.frame.get())
  }

  /**
   * Terminal 1's window opens at once and takes the keyboard, and what was typed on the console
   * for it, while its terminal starts; the console moves into its panel. If no terminal opens,
   * the console comes back in front: it says why, and it has a shell.
   */
  booted(): void {
    const generation = ++this.#bootGeneration
    // Live first, so the status is Terminal 1's from the start; the console lets go of the
    // keyboard last, so an open phone keyboard stays up.
    this.#setLive(true)
    const opened = this.#ctx.terminals.openFirst()
    this.#panel.toPanel()
    void opened.then((id) => {
      if (id === null && generation === this.#bootGeneration) this.#panel.show()
    })
  }

  shellChanged(readiness: ShellReadiness): void {
    this.#showsStatus = readiness === ShellReadiness.Starting
    if (!this.#showsStatus) this.#topBar.setStatus('')
  }

  /** The console takes the stage back, so boot output and recovery stay in view. */
  stopped(): void {
    this.#bootGeneration++
    this.#showsStatus = true
    this.#setLive(false)
    this.#launcher.hide()
    this.#ctx.wm.closeLayer(OVERVIEW_LAYER.id)
    this.#panel.toStage()
  }

  status(text: string): void {
    if (this.#showsStatus) this.#topBar.setStatus(text)
  }

  consoleExited(): void {
    this.#ctx.terminals.console.notice(CONSOLE_ENDED)
  }

  /** The console comes forward over the launcher, which closes first. */
  errorShown(): void {
    if (!this.#live) return
    this.#launcher.hide()
    this.#panel.show()
  }

  toggleConsole(): void {
    if (!this.#live) return
    this.#launcher.hide()
    this.#panel.toggle()
  }

  /** The launcher closes first, so the new terminal takes focus. */
  newTerminal(): void {
    this.#launcher.hide()
    void this.#ctx.newTerminal()
  }

  /**
   * The overview comes forward over the launcher and the console panel, which close first. It
   * belongs to a live shell's windows, like the console panel.
   */
  toggleOverview(): boolean {
    const output = this.#ctx.wm.engine.frame.get().outputs.get(MAIN_OUTPUT)
    if (!this.#live || output?.presentation !== Presentation.Single) return false
    this.#launcher.hide()
    this.#panel.hide()
    return this.#ctx.wm.toggleOverview()
  }

  layerDismissed(layer: LayerEntry): boolean {
    if (layer.id === CONSOLE_PANEL_LAYER) {
      this.#panel.dismissed()
      return true
    }
    if (layer.id !== LAUNCHER_LAYER) return false
    this.#launcher.dismissed()
    return true
  }

  focusCleared(): void {}

  visibleView(): View {
    const { terminals, wm } = this.#ctx
    if (this.consoleInFront()) return terminals.console
    return terminals.visible(wm.engine.focusedId)
  }

  consoleInFront(): boolean {
    return !this.#live || this.#panel.open
  }

  setPendingClipboard(pending: boolean): void {
    this.#topBar.setPendingClipboard(pending)
  }

  /** Closed over a console that is holding typing, the launcher gives the keyboard back to it. */
  #launcherChanged(open: boolean): void {
    const { terminals } = this.#ctx
    this.#topBar.setLauncherOpen(open)
    if (!open && terminals.first) terminals.console.focus()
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
    if (output) this.#launcher.setLayout(output.layout)
    if (output && this.#ctx.main.dataset.formFactor !== output.formFactor) {
      this.#ctx.main.dataset.formFactor = output.formFactor
    }
    this.#hint.hidden = !this.#live || frame.windows.size > 0
  }
}
