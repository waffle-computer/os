import { Controls, noControls } from './controls'
import type { ConsoleBuilder, ConsoleModeModel, ShellAvailability } from './parts'
import type { MirrorSet } from '../../session/session'
import { WmCommandKind } from '../../wm'
import { ShellReadiness } from '../../session/shell-startup'
import { Answer } from '../confirm-bar'
import { LiveConfirm } from '../recovery'
import {
  initialAvailability,
  LOCAL_BOOT,
  localBoot,
  mayTakeFocus,
  sharedTerminals,
  STOPPED,
  type ShellUi,
  type ShellUiContext,
} from './ui'

function canCycle(mirrors: MirrorSet | undefined): boolean {
  if (!mirrors) return false
  return mirrors.extras.length + Number(Boolean(mirrors.console)) > 1
}

/** The stock console leaves the stage clear and puts the switch beside the touch keys. */
const cycleButton: ConsoleBuilder = ({ slot, signal, bind }) => {
  const next = slot.ownerDocument.createElement('button')
  next.type = 'button'
  next.textContent = 'Next terminal'
  next.addEventListener('pointerdown', (event) => event.preventDefault(), { signal })
  slot.style.display = 'contents'
  slot.append(next)
  bind.nextTerminal(next)
  return {
    update(model) {
      next.hidden = !model.canCycle
    },
    dispose: () => next.remove(),
  }
}

/**
 * Console mode: `/dev/console` fills the stage with no chrome, and GUI clients are presented
 * one at a time over it (the engine's kiosk policy). `exit` on the console powers off.
 */
export class ConsoleUi implements ShellUi {
  readonly #ctx: ShellUiContext
  #controls?: Controls<ConsoleModeModel>
  #readiness: ShellReadiness
  #availability: ShellAvailability
  #consoleAvailable: boolean
  #canCycle: boolean
  #status: string
  #pending = false

  constructor(ctx: ShellUiContext) {
    ctx.signal.throwIfAborted()
    this.#ctx = ctx
    this.#availability = initialAvailability(ctx)
    this.#consoleAvailable = !ctx.following || Boolean(ctx.following.mirrors?.console)
    this.#canCycle = canCycle(ctx.following?.mirrors)
    this.#readiness = ctx.readiness ?? ShellReadiness.Starting
    this.#status = ctx.status ?? ''
    this.#pending = !ctx.following && Boolean(ctx.pendingClipboard)
    ctx.signal.addEventListener('abort', () => ctx.bar.dismissBanner(LiveConfirm.Clipboard), {
      once: true,
    })
    if (ctx.parts.consoleMode !== noControls) {
      this.#controls = this.#mountControls(ctx.main, ctx.parts.consoleMode)
      ctx.wm.engine.frame.subscribe(() => this.#render(), ctx.signal)
    }
    if (this.#pending) this.#offerCopy()
  }

  #mountControls(parent: HTMLElement, build: ConsoleBuilder): Controls<ConsoleModeModel> {
    const ctx = this.#ctx
    const controls = new Controls(parent, ctx.signal, this.#model(), ctx.active)
    controls.mount(build, {
      focusConsole: (button) =>
        controls.add(
          button,
          () => ctx.terminals.focusStage(),
          (state) => state.consoleAvailable && state.consoleInFront,
        ),
      nextTerminal: (button) =>
        controls.add(
          button,
          (_, bound) => {
            button.blur()
            if (bound() && this.#canCycle)
              ctx.wm.engine.run([{ kind: WmCommandKind.FocusAdjacent, delta: 1 }])
          },
          (state) => state.canCycle,
        ),
    })
    return controls
  }

  #model(): ConsoleModeModel {
    const frame = this.#ctx.wm.engine.frame.get()
    return {
      ...this.#availability,
      consoleAvailable: this.#consoleAvailable,
      canCycle: this.#canCycle,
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
    this.#availability = LOCAL_BOOT
    this.#consoleAvailable = true
    this.#canCycle = false
    this.#render()
    this.focusCleared()
    admit()
  }

  following(mirrors: MirrorSet | undefined): void {
    const { signal, terminals, touchKeys } = this.#ctx
    if (signal.aborted) return
    this.#availability = sharedTerminals(mirrors)
    this.#consoleAvailable = Boolean(mirrors?.console)
    this.#canCycle = canCycle(mirrors)
    if (!this.#controls && this.#canCycle)
      this.#controls = this.#mountControls(touchKeys, cycleButton)
    this.setPendingClipboard(false)
    if (!signal.aborted && mirrors?.console && this.consoleInFront()) terminals.restoreMirrorFocus()
  }

  shellChanged(readiness: ShellReadiness): void {
    this.#readiness = readiness
    this.#render()
  }

  stopped(): void {
    this.#availability = STOPPED
    this.#consoleAvailable = true
    this.#canCycle = false
    this.shellChanged(ShellReadiness.Starting)
  }

  status(text: string): void {
    if (this.#status === text) return
    this.#status = text
    this.#render()
  }

  newTerminal(output?: string): void {
    const { signal, wm } = this.#ctx
    if (signal.aborted || !localBoot(this.#availability) || !wm.views.newTerminalAvailable) return
    void this.#ctx.newTerminal(output)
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
    this.#ctx.terminals.focusStage()
  }

  consoleInFront(): boolean {
    return this.#ctx.wm.engine.frame.get().consoleFocused
  }

  /** With no chrome, a clipboard export waiting for a click is offered in the confirm bar. */
  setPendingClipboard(pending: boolean): void {
    this.#pending = pending && !this.#availability.following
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
    bar.showNotice({
      id: LiveConfirm.Clipboard,
      title: 'A program copied text.',
      current: () => !signal.aborted && this.#pending,
      actions: [
        {
          id: LiveConfirm.Clipboard,
          label: 'Copy to clipboard',
          primary: true,
          onClick: () => this.#ctx.confirmClipboard(),
        },
        { id: Answer.Cancel, label: 'Cancel', onClick: () => this.#ctx.discardClipboard() },
      ],
    })
  }
}
