import type { ShellReadiness } from '../../session/shell-startup'
import { LiveConfirm } from '../recovery'
import { ConsolePlacement } from './console-panel'
import { mayTakeFocus, type ShellUi, type ShellUiContext } from './ui'

/**
 * Console mode: `/dev/console` fills the stage with no chrome, and GUI clients are presented
 * one at a time over it (the engine's kiosk policy). `exit` on the console powers off.
 */
export class ConsoleUi implements ShellUi {
  readonly #ctx: ShellUiContext

  constructor(ctx: ShellUiContext) {
    this.#ctx = ctx
    ctx.console.dataset.placement = ConsolePlacement.Stage
    ctx.signal.addEventListener('abort', () => ctx.bar.dismissBanner(LiveConfirm.Clipboard), {
      once: true,
    })
  }

  /** The console is the first shell. */
  booted(admit: () => void): void {
    if (this.#ctx.signal.aborted) return
    this.focusCleared()
    admit()
  }

  /** Placement is set on mount. There is no status bar or input handoff to repeat. */
  resume(_readiness: ShellReadiness): void {}

  shellChanged(): void {}

  stopped(): void {}

  status(): void {}

  errorShown(): void {}

  toggleConsole(): void {}

  newTerminal(): void {
    if (!this.#ctx.signal.aborted) void this.#ctx.newTerminal()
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
    if (this.#ctx.signal.aborted || !this.consoleInFront() || !mayTakeFocus(this.#ctx)) return
    this.#ctx.terminals.console.focus()
  }

  consoleInFront(): boolean {
    return this.#ctx.wm.engine.frame.get().consoleFocused
  }

  /** With no chrome, a clipboard export waiting for a click is offered in the confirm bar. */
  setPendingClipboard(pending: boolean): void {
    const { bar, signal } = this.#ctx
    if (signal.aborted) return
    if (!pending) {
      bar.dismissBanner(LiveConfirm.Clipboard)
      return
    }
    bar.showBanner({
      id: LiveConfirm.Clipboard,
      title: 'A program copied text.',
      current: () => !signal.aborted,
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
