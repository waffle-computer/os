import type { View } from '../../terminal/terminal'
import { LiveConfirm } from '../recovery'
import { ConsolePlacement } from './console-panel'
import { PowerMode, type ShellUi, type ShellUiContext } from './ui'

/**
 * Console mode: `/dev/console` fills the stage with no chrome, and GUI clients are presented
 * one at a time over it (the engine's kiosk policy). `exit` on the console powers off.
 */
export class ConsoleUi implements ShellUi {
  readonly #ctx: ShellUiContext

  constructor(ctx: ShellUiContext) {
    this.#ctx = ctx
    ctx.console.dataset.placement = ConsolePlacement.Stage
  }

  /** The console is the first shell. */
  booted(): Promise<void> {
    const { terminals } = this.#ctx
    if (this.consoleInFront()) terminals.console.focus()
    terminals.deliverToConsole()
    return terminals.consoleReady()
  }

  stopped(): void {}

  status(): void {}

  /** As on a real console, ending its shell powers the machine off. */
  consoleExited(): void {
    this.#ctx.power(PowerMode.PowerOff, false)
  }

  errorShown(): void {}

  toggleConsole(): void {}

  newTerminal(): void {
    void this.#ctx.newTerminal()
  }

  /** Console mode presents one client at a time already: it has no overview. */
  toggleOverview(): boolean {
    return false
  }

  layerDismissed(): boolean {
    return false
  }

  /** Stepping past the last client, or closing it, brings the console to the front. */
  focusCleared(): void {
    if (this.consoleInFront()) this.#ctx.terminals.console.focus()
  }

  visibleView(): View {
    const { terminals, wm } = this.#ctx
    if (this.consoleInFront()) return terminals.console
    return terminals.visible(wm.engine.focusedId)
  }

  consoleInFront(): boolean {
    return this.#ctx.wm.engine.frame.get().consoleFocused
  }

  /** With no chrome, a clipboard export waiting for a click is offered in the confirm bar. */
  setPendingClipboard(pending: boolean): void {
    const { bar } = this.#ctx
    if (!pending) {
      bar.dismissBanner(LiveConfirm.Clipboard)
      return
    }
    bar.showBanner({
      id: LiveConfirm.Clipboard,
      title: 'A program copied text.',
      actions: [
        {
          id: LiveConfirm.Clipboard,
          label: 'Copy to clipboard',
          primary: true,
          onClick: () => this.#ctx.confirmClipboard(),
        },
      ],
    })
  }
}
