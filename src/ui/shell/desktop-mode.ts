import type { MirrorSet } from '../../session/session'
import { stationarySession } from '../../session/wayland'
import { ShellReadiness } from '../../session/shell-startup'
import {
  MAIN_OUTPUT,
  OVERVIEW_LAYER,
  Presentation,
  WindowKind,
  WindowStateKey,
  WmShortcut,
  type LayerEntry,
  type WindowView,
} from '../../wm'
import type { SecondaryDesktopDocument } from '../desktop-document'
import { DesktopWindows, type DesktopChoices } from './desktop-windows'
import type { DesktopOutput } from './outputs'
import { ConsolePanel } from './console-panel'
import { Controls, modeEditor, noControls } from './controls'
import { Launcher, LAUNCHER_LAYER } from './launcher'
import type { DesktopModel, ShellAvailability } from './parts'
import {
  initialAvailability,
  LOCAL_BOOT,
  localBoot,
  mayTakeFocus,
  PowerMode,
  sharedTerminals,
  STOPPED,
  type ShellUi,
  type ShellUiContext,
} from './ui'

/** A Wayland app keeps its own name while the shell is starting. */
function title(view: WindowView | undefined, status: string): string {
  if (view?.kind === WindowKind.Wayland) return view.label
  return status || (view?.label ?? '')
}

function layerControl(register: (signal: AbortSignal) => void) {
  return () => {
    const owner = new AbortController()
    register(owner.signal)
    return () => owner.abort()
  }
}

export class DesktopUi implements ShellUi {
  readonly #topBar: Controls<DesktopModel>
  readonly #launcher: Launcher
  readonly #windows: DesktopWindows
  readonly #otherBars = new Set<() => void>()
  readonly #panel: ConsolePanel
  readonly #panelControls?: Controls<DesktopModel>
  readonly #hint: Controls<DesktopModel>
  readonly #shortcuts: DesktopModel['shortcuts']
  #availability: ShellAvailability
  #readiness: ShellReadiness
  #status: string
  #pending: boolean

  constructor(private readonly ctx: ShellUiContext) {
    const { wm, signal, parts, main, stage, terminals } = ctx
    signal.throwIfAborted()
    this.#availability = initialAvailability(ctx)
    this.#readiness = ctx.readiness ?? ShellReadiness.Starting
    this.#status = ctx.status ?? ''
    this.#pending = !ctx.following && Boolean(ctx.pendingClipboard)
    this.#shortcuts = {
      newTerminal: wm.keys.label(WmShortcut.NewTerminal),
      toggleOverview: wm.keys.label(WmShortcut.ToggleOverview),
      toggleConsole: wm.keys.label(WmShortcut.ToggleConsole),
    }
    const { formFactor } = main.dataset
    signal.addEventListener(
      'abort',
      () => {
        if (formFactor === undefined) delete main.dataset.formFactor
        else main.dataset.formFactor = formFactor
      },
      { once: true },
    )
    this.#panel = new ConsolePanel(ctx.console, wm, terminals.console, signal, () => {
      terminals.consoleMoved()
      this.#render()
    })
    this.#panel.registerControl(ctx.touchKeys)
    if (this.#availability.live) this.#panel.toPanel()
    signal.throwIfAborted()
    this.#windows = new DesktopWindows(
      ctx,
      () => this.#render(),
      (child, output, choices) => this.#secondary(child, output, choices),
    )
    if (stationarySession()) {
      const open = () => this.#windows.open()
      const scope = globalThis as typeof globalThis & { __openProofDesk?: () => Promise<void> }
      scope.__openProofDesk = open
      signal.addEventListener(
        'abort',
        () => {
          if (scope.__openProofDesk === open) delete scope.__openProofDesk
        },
        { once: true },
      )
    }
    const model = this.#model()
    this.#launcher = new Launcher(
      main,
      wm,
      {
        active: ctx.active,
        newTerminal: () => this.newTerminal(),
        openDesktop: () => void this.#windows.open(),
        toggleConsole: () => this.toggleConsole(),
        setLayout: (layout) => wm.setLayout(layout),
        setCardLook: (look) => {
          wm.views.setCardLook(look)
          ctx.onCardLookChange?.(look)
          this.#render()
        },
        reboot: () => ctx.power(PowerMode.Reboot, true),
        powerOff: () => ctx.power(PowerMode.PowerOff, true),
        openChanged: (open) => this.#launcherChanged(open),
        fail: ctx.fail,
      },
      signal,
      parts.launcher,
      model,
    )
    this.#topBar = this.#mountBar(main, signal, model, MAIN_OUTPUT)
    this.#hint = this.#mountHint(stage, signal, model, MAIN_OUTPUT)
    if (parts.consolePanel !== noControls) this.#panelControls = this.#mountPanel(model)
    wm.engine.frame.subscribe(() => this.#render(), signal)
    wm.views.onNewTerminalAvailabilityChange(() => this.#render(), signal)
  }

  #secondary(child: SecondaryDesktopDocument, output: DesktopOutput, choices: DesktopChoices) {
    const { lifetime, controls, stage } = child
    const model = () => this.#model(output, choices)
    const initial = model()
    const bar = this.#mountBar(controls, lifetime, initial, output.id)
    const hint = this.#mountHint(stage, lifetime, initial, output.id)
    const render = () => {
      if (lifetime.aborted || !this.ctx.wm.engine.frame.get().outputs.has(output.id)) return
      try {
        const next = model()
        bar.update(next)
        if (hint.slot.hidden === next.empty) hint.slot.hidden = !next.empty
        hint.update(next)
      } catch (error) {
        if (!lifetime.aborted) this.ctx.fail(error)
      }
    }
    this.#otherBars.add(render)
    lifetime.addEventListener('abort', () => this.#otherBars.delete(render), { once: true })
    choices.observe(render)
    render()
  }

  #mountHint(stage: HTMLElement, signal: AbortSignal, model: DesktopModel, id: string) {
    const hint = new Controls(stage, signal, model, this.ctx.active)
    hint.slot.hidden = !model.empty
    hint.mount(this.ctx.parts.emptyHint, {
      newTerminal: (button) =>
        hint.add(
          button,
          (_, bound) => {
            button.blur()
            if (bound()) this.newTerminal(id)
          },
          (state) => state.empty,
        ),
    })
    return hint
  }

  #mountPanel(model: DesktopModel): Controls<DesktopModel> {
    const { parts, signal, terminals } = this.ctx
    const panel = new Controls(this.ctx.console, signal, model, this.ctx.active)
    panel.slot.hidden = !model.panelOpen
    panel.mount(parts.consolePanel, {
      close: (button) =>
        panel.add(
          button,
          () => this.#panel.hide(),
          (state) => state.panelOpen && state.consoleAvailable,
        ),
      focusConsole: (button) =>
        panel.add(
          button,
          () => terminals.console.focus(),
          (state) => state.panelOpen && state.consoleAvailable,
        ),
    })
    return panel
  }

  #mountBar(parent: HTMLElement, signal: AbortSignal, model: DesktopModel, id: string) {
    const { wm, parts } = this.ctx
    const bar = new Controls(parent, signal, model, this.ctx.active)
    const main = id === MAIN_OUTPUT
    bar.mount(parts.topBar, {
      toggleLauncher: (button) =>
        bar.add(
          button,
          () => this.#launcher.toggle(),
          () => main,
          main
            ? layerControl((signal) =>
                wm.views.registerLayerElement(LAUNCHER_LAYER, button, signal),
              )
            : undefined,
        ),
      toggleConsole: (button) =>
        bar.add(
          button,
          () => this.toggleConsole(),
          (state) => main && state.live && state.consoleAvailable,
          main ? layerControl((signal) => this.#panel.registerControl(button, signal)) : undefined,
        ),
      newTerminal: (button) =>
        bar.add(
          button,
          () => this.newTerminal(id),
          (state) => state.newTerminalAvailable,
        ),
      setLayout: (button, layout) =>
        bar.add(
          button,
          () => wm.setLayout(layout, id),
          (state) => !state.phone,
        ),
      toggleOverview: (button) =>
        bar.add(
          button,
          () => this.toggleOverview(),
          (state) => main && state.live && state.phone && Boolean(state.front),
        ),
      confirmClipboard: (button) =>
        bar.add(
          button,
          () => this.ctx.confirmClipboard(),
          (state) => state.pendingClipboard,
        ),
      exitFullscreen: (button) =>
        bar.add(
          button,
          ({ focused }) => {
            if (focused?.fullscreen) wm.toggleState(focused.id, WindowStateKey.Fullscreen)
          },
          (state) => Boolean(state.focused?.fullscreen),
        ),
    })
    return bar
  }

  /** Terminal 1 takes queued typing even if painting that change retires the presentation. */
  booted(admit: () => void): void {
    if (this.ctx.signal.aborted) return
    this.#availability = LOCAL_BOOT
    this.#render()
    admit()
    this.#panel.toPanel()
  }

  following(mirrors: MirrorSet | undefined): void {
    if (this.ctx.signal.aborted) return
    const entering = !this.#availability.live
    this.#availability = sharedTerminals(mirrors)
    this.#pending = false
    if (!mirrors) {
      this.#readiness = ShellReadiness.Starting
      this.ctx.wm.closeLayer(OVERVIEW_LAYER.id)
      this.#panel.toStage()
      this.#render()
      return
    }
    if (entering) this.#panel.toPanel()
    if (!mirrors.console) this.#panel.hide()
    else if (!mirrors.extras.length) this.#panel.show(this.ctx.terminals.canFocus())
    this.#render()
  }

  shellChanged(readiness: ShellReadiness): void {
    this.#readiness = readiness
    this.#render()
  }

  stopped(): void {
    if (this.ctx.signal.aborted) return
    this.#readiness = ShellReadiness.Starting
    this.#availability = STOPPED
    this.#windows.close()
    this.#launcher.hide()
    if (!this.ctx.signal.aborted) this.ctx.wm.closeLayer(OVERVIEW_LAYER.id)
    this.#panel.toStage()
    this.#render()
  }

  status(text: string): void {
    if (this.#status === text) return
    this.#status = text
    this.#render()
  }

  errorShown(takeFocus = true): void {
    if (this.ctx.signal.aborted || !this.#availability.live || !this.#availability.consoleAvailable)
      return
    this.#launcher.hide()
    this.#panel.show(takeFocus)
  }

  toggleConsole(): void {
    if (this.ctx.signal.aborted || !this.#availability.live || !this.#availability.consoleAvailable)
      return
    this.#launcher.hide()
    this.#panel.toggle()
  }

  /** The user asked for a window, so nothing of this mode stays above it or keeps the keyboard. */
  #windowsInFront(): void {
    this.#launcher.hide()
    this.#panel.hide()
  }

  newTerminal(output = MAIN_OUTPUT): void {
    if (!this.#canOpenTerminal()) return
    this.#windowsInFront()
    if (!this.#canOpenTerminal()) return
    const doc =
      output === MAIN_OUTPUT
        ? this.ctx.main.ownerDocument
        : this.ctx.wm.outputs.get(output)?.stage.ownerDocument
    if (!doc) return
    modeEditor(doc)?.blur()
    if (this.#canOpenTerminal()) void this.ctx.newTerminal(output)
  }

  #canOpenTerminal(): boolean {
    return (
      !this.ctx.signal.aborted &&
      localBoot(this.#availability) &&
      this.ctx.wm.views.newTerminalAvailable
    )
  }

  toggleOverview(): boolean {
    if (this.ctx.signal.aborted || !this.#availability.live) return false
    const output = this.ctx.wm.engine.frame.get().outputs.get(MAIN_OUTPUT)
    if (output?.presentation !== Presentation.Single) return false
    this.#windowsInFront()
    return !this.ctx.signal.aborted && this.ctx.wm.toggleOverview()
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
    return !this.#availability.live || this.#panel.open
  }

  setPendingClipboard(pending: boolean): void {
    this.#pending = pending && !this.#availability.following
    this.#render()
  }

  #launcherChanged(open: boolean): void {
    this.#render()
    const { terminals, signal } = this.ctx
    if (signal.aborted || open || !mayTakeFocus(this.ctx)) return
    if (this.#availability.following) return terminals.restoreMirrorFocus()
    if (terminals.first) terminals.console.focus()
  }

  #model(secondary?: DesktopOutput, choices = this.#windows.main): DesktopModel {
    const { wm, main } = this.ctx
    const frame = wm.engine.frame.get()
    const output = frame.outputs.get(secondary?.id ?? MAIN_OUTPUT)!
    if (!secondary && main.dataset.formFactor !== output.formFactor)
      main.dataset.formFactor = output.formFactor
    const selected = frame.focusedId === null ? undefined : frame.windows.get(frame.focusedId)
    const id = output.recentIds[0]
    const front = id === undefined ? undefined : frame.windows.get(id)
    const focused = choices ? front : selected
    const starting = this.#readiness === ShellReadiness.Starting && (!choices || selected === front)
    const progress = starting ? this.#status : ''
    const newTerminalAvailable = this.#canOpenTerminal()
    return {
      secondaryName: secondary?.name,
      destinations: choices?.current(id),
      dragHint: choices?.hint,
      ...this.#availability,
      readiness: this.#readiness,
      status: this.#status,
      pendingClipboard: !secondary && this.#pending,
      title: title(focused, progress),
      focused,
      front,
      frontTitle: title(front, progress),
      windowCount: output.windowIds.length,
      newTerminalAvailable,
      empty: newTerminalAvailable && !output.windowIds.length,
      consoleInFront: this.consoleInFront(),
      panelOpen: !secondary && this.#panel.open,
      launcherOpen: !secondary && wm.isOpen(LAUNCHER_LAYER),
      overviewOpen: wm.isOpen(OVERVIEW_LAYER.id),
      phone: output.presentation === Presentation.Single,
      layout: output.layout,
      cardLook: wm.views.cardLook,
      shortcuts: this.#shortcuts,
    }
  }

  #render(): void {
    if (this.ctx.signal.aborted) return
    const main = this.ctx.wm.engine.frame.get().outputs.get(MAIN_OUTPUT)
    if (main?.presentation === Presentation.Single) this.#windows.close()
    if (this.ctx.signal.aborted) return
    const model = this.#model()
    if (this.#hint.slot.hidden === model.empty) this.#hint.slot.hidden = !model.empty
    const panel = this.#panelControls
    if (panel && panel.slot.hidden === model.panelOpen) panel.slot.hidden = !model.panelOpen
    try {
      this.#topBar.update(model)
      this.#launcher.update(model)
      this.#hint.update(model)
      panel?.update(model)
      for (const render of this.#otherBars) render()
    } catch (error) {
      this.ctx.fail(error)
    }
  }
}
