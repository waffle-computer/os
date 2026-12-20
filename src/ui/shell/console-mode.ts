import { Controls, noControls } from './controls'
import type { ConsoleModel } from './parts'
import { ShellReadiness } from '../../session/shell-startup'
import { LiveConfirm } from '../recovery'
import { ConsolePlacement } from './console-panel'
import { mayTakeFocus, type ShellUi, type ShellUiContext } from './ui'

/**
 * Console mode: `/dev/console` fills the stage with no chrome, and GUI clients are presented
 * one at a time over it (the engine's kiosk policy). `exit` on the console powers off.
 */
export class ConsoleUi implements ShellUi {
  readonly #ctx: ShellUiContext
  readonly #controls?: Controls<ConsoleModel>
  #readiness: ShellReadiness
  #live: boolean
  #status: string
  #pending = false

  constructor(ctx: ShellUiContext) {
    ctx.signal.throwIfAborted()
    this.#ctx = ctx
    this.#live = ctx.readiness !== undefined
    this.#readiness = ctx.readiness ?? ShellReadiness.Starting
    this.#status = ctx.status ?? ''
    this.#pending = ctx.pendingClipboard ?? false
    ctx.console.dataset.placement = ConsolePlacement.Stage
    ctx.signal.addEventListener('abort', () => ctx.bar.dismissBanner(LiveConfirm.Clipboard), {
      once: true,
    })
    if (ctx.parts.consoleMode !== noControls) this.#controls = this.#mountControls(ctx)
    if (this.#pending) this.#offerCopy()
  }

  #mountControls(ctx: ShellUiContext): Controls<ConsoleModel> {
    const controls = new Controls(ctx.main, ctx.signal, this.#model(), ctx.active)
    controls.mount(ctx.parts.consoleMode, {
      focusConsole: (button) =>
        controls.add(
          button,
          () => ctx.terminals.console.focus(),
          (state) => state.consoleInFront,
        ),
    })
    ctx.wm.engine.frame.subscribe(() => this.#render(), ctx.signal)
    return controls
  }

  #model(): ConsoleModel {
    const frame = this.#ctx.wm.engine.frame.get()
    return {
      live: this.#live,
      readiness: this.#readiness,
      status: this.#status,
      pendingClipboard: this.#pending,
      focused: frame.focusedId === null ? undefined : frame.windows.get(frame.focusedId),
      consoleInFront: frame.consoleFocused,
    }
  }

  #render(): void {
    if (this.#ctx.signal.aborted) return
    try {
      this.#controls?.update(this.#model())
    } catch (error) {
      this.#ctx.fail(error)
    }
  }

  /** The console is the first shell. */
  booted(admit: () => void): void {
    if (this.#ctx.signal.aborted) return
    this.#live = true
    this.#render()
    this.focusCleared()
    admit()
  }

  shellChanged(readiness: ShellReadiness): void {
    this.#readiness = readiness
    this.#render()
  }

  stopped(): void {
    this.#live = false
    this.shellChanged(ShellReadiness.Starting)
  }

  status(text: string): void {
    if (this.#status === text) return
    this.#status = text
    this.#render()
  }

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
  focusCleared(takeFocus = mayTakeFocus(this.#ctx)): void {
    if (this.#ctx.signal.aborted || !takeFocus || !this.consoleInFront()) return
    if (this.#ctx.wm.engine.layers.some((layer) => layer.holdsFocus)) return
    this.#ctx.terminals.console.focus()
  }

  consoleInFront(): boolean {
    return this.#ctx.wm.engine.frame.get().consoleFocused
  }

  /** With no chrome, a clipboard export waiting for a click is offered in the confirm bar. */
  setPendingClipboard(pending: boolean): void {
    this.#pending = pending
    this.#render()
    this.#offerCopy()
  }

  #offerCopy(): void {
    const { bar, signal } = this.#ctx
    if (signal.aborted) return
    if (!this.#pending) {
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
