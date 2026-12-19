import type { CompositorWmPort } from '../../compositor/host'
import {
  DEFAULT_CARD_LOOK,
  DismissReason,
  LayoutMode,
  MAIN_OUTPUT,
  WindowKind,
  WmCommandKind,
  WmEngine,
  WmViews,
  type WmOutput,
  type WmParts,
  type CardLookValue,
  type FrameClock,
  type HostedKeys,
  type KeyboardClient,
  type LayerEntry,
  type LayoutModeValue,
  type ShellModeValue,
  type ViewportMetrics,
  type WindowKindValue,
  type WindowStateKeyValue,
  type WmEffectsPort,
} from '../../wm'

const TERMINAL_RESTORE_PREFIX = 'term:'
const TERMINAL_ID_PREFIX = 'terminal-'

/** Engine effects (focus effects run after the frame is in the DOM) plus shell actions. */
export interface ShellWmCallbacks extends Omit<WmEffectsPort, 'arranged'> {
  layoutApplied(): void
  /** The pointer holds window `id` to move it, or let it go (`null`). */
  windowHeld(id: string | null): void
  newTerminal(): void
  toggleConsole(): void
  /** The overview chord; `false` leaves the key to the page. */
  toggleOverview(): boolean
  keyboard(): KeyboardClient | null
}

export interface TerminalWindowOptions {
  readonly id: string
  readonly title: string
  readonly mount: HTMLElement
}

const COARSE_POINTER_QUERY = '(any-pointer: coarse)'

function cssPx(value: string): number {
  const px = Number.parseFloat(value)
  return Number.isFinite(px) ? Math.max(0, px) : 0
}

function frameClock(view: Window): FrameClock {
  return {
    requestFrame: (callback) => view.requestAnimationFrame(callback),
    cancelFrame: (handle) => view.cancelAnimationFrame(handle),
  }
}

/** The window manager as the shell uses it: one engine, its views and the compositor port. */
export class ShellWm {
  readonly engine: WmEngine
  readonly views: WmViews
  /** What the compositor host drives the window manager through. */
  readonly compositorPort: CompositorWmPort
  readonly #output: WmOutput
  get keys(): HostedKeys {
    const keys = this.views.keys(this.#stage.ownerDocument)
    if (!keys) throw new Error('No shell presentation')
    return keys
  }
  readonly #stage: HTMLElement
  /** Any coarse pointer: with a narrow stage, the output is a phone. */
  readonly #coarse: MediaQueryList

  /** The output and its client mounts outlive every presentation. */
  constructor(
    stage: HTMLElement,
    shell: ShellModeValue,
    callbacks: ShellWmCallbacks,
    signal: AbortSignal,
    titleBarHeightPx?: number,
  ) {
    this.#stage = stage
    const view = stage.ownerDocument.defaultView!
    this.#coarse = view.matchMedia(COARSE_POINTER_QUERY)
    const clock = frameClock(view)
    this.engine = new WmEngine(
      {
        configure: (configure) => callbacks.configure(configure),
        focusChanged: (id, explicit) => {
          this.engine.frame.flush()
          callbacks.focusChanged(id, explicit)
        },
        focusRefreshed: (id, explicit) => {
          this.engine.frame.flush()
          callbacks.focusRefreshed(id, explicit)
        },
        closeRequested: (id) => callbacks.closeRequested(id),
        layerDismissed: (layer, reason) => callbacks.layerDismissed(layer, reason),
        arranged: (report) => this.views.arranged(report),
      },
      { clock, viewport: this.#measureViewport(), shell, titleBarHeightPx },
    )
    this.views = new WmViews({
      engine: this.engine,
      clock,
      client: () => callbacks.keyboard(),
      onNewTerminal: () => callbacks.newTerminal(),
      onToggleConsole: () => callbacks.toggleConsole(),
      onToggleOverview: () => callbacks.toggleOverview(),
      onLayoutApplied: () => callbacks.layoutApplied(),
      onWindowHeld: (id) => callbacks.windowHeld(id),
    })
    this.compositorPort = {
      run: (commands) => this.engine.run(commands),
      registerMount: (id, element) => this.views.registerMount(id, element),
      unregisterMount: (id, element) => this.views.unregisterMount(id, element),
      registerLayerElement: (layerId, element, signal) =>
        this.views.registerLayerElement(layerId, element, signal),
      adopt: (windowId, edge) => this.views.adopt(windowId, edge),
      placeOf: (windowId) => this.views.placeOf(windowId),
    }
    this.#output = this.views.attachOutput(MAIN_OUTPUT, stage, signal)
  }

  present(parts: WmParts, signal: AbortSignal): void {
    this.#output.present(parts, signal)
    signal.throwIfAborted()
    const stage = this.#stage
    // The top bar and the confirm bar share `<main>` with the stage, so the stage resizes
    // without a window resize when either appears.
    const fit = () => {
      if (!signal.aborted) this.updateViewport(parts.footer)
    }
    const resize = new ResizeObserver(fit)
    resize.observe(stage)
    signal.addEventListener('abort', () => resize.disconnect(), { once: true })
    this.#coarse.addEventListener('change', fit, { signal })
  }

  get layout(): LayoutModeValue {
    return this.engine.layoutOf(MAIN_OUTPUT) ?? LayoutMode.Floating
  }

  /** Opens or closes the phone overview; `false` where windows are not presented one at a time. */
  toggleOverview(): boolean {
    return this.views.toggleOverview()
  }

  setLayout(layout: LayoutModeValue): void {
    this.engine.run([{ kind: WmCommandKind.SetLayout, output: MAIN_OUTPUT, layout }])
  }

  #cardLook: CardLookValue = DEFAULT_CARD_LOOK
  get cardLook(): CardLookValue {
    return this.#cardLook
  }

  /** How a phone's window picker lays out its cards. */
  setCardLook(look: CardLookValue): void {
    this.#cardLook = look
    this.views.setCardLook(look)
  }

  updateViewport(footer: WmParts['footer'] | undefined): void {
    const viewport = this.#measureViewport(footer)
    this.engine.run([{ kind: WmCommandKind.SetViewport, output: MAIN_OUTPUT, viewport }])
  }

  /** Registers the terminal's mount, then adds and focuses its window. */
  addTerminal(options: TerminalWindowOptions): void {
    this.views.registerMount(options.id, options.mount)
    const ordinal = options.id.startsWith(TERMINAL_ID_PREFIX)
      ? options.id.slice(TERMINAL_ID_PREFIX.length)
      : options.id
    this.engine.run([
      {
        kind: WmCommandKind.AddWindow,
        id: options.id,
        windowKind: WindowKind.Terminal,
        restoreKey: `${TERMINAL_RESTORE_PREFIX}${ordinal}`,
        title: options.title,
        focus: true,
      },
    ])
    this.engine.frame.flush()
  }

  removeWindow(id: string, mount: HTMLElement): void {
    this.engine.run([{ kind: WmCommandKind.RemoveWindow, id }])
    this.views.unregisterMount(id, mount)
    this.engine.frame.flush()
  }

  toggleState(id: string, state: WindowStateKeyValue): void {
    this.engine.run([{ kind: WmCommandKind.ToggleState, id, state }])
  }

  /** Whether a window of this kind is open (`kind` omitted: any window). */
  hasWindows(kind?: WindowKindValue): boolean {
    const windows = Array.from(this.engine.windowIds, (id) => this.engine.get(id))
    return windows.some((win) => win !== undefined && (kind === undefined || win.kind === kind))
  }

  isOpen(layerId: string): boolean {
    return this.engine.layers.some((layer) => layer.id === layerId)
  }

  openLayer(layer: LayerEntry): void {
    this.engine.run([{ kind: WmCommandKind.OpenLayer, layer }])
  }

  /** Closes a layer its owner closed; the owner is not told again. */
  closeLayer(id: string): void {
    this.engine.run([{ kind: WmCommandKind.DismissLayer, id, reason: DismissReason.Owner }])
  }

  /** The stage's padding is the part of it the screen keeps (the home indicator, notches). */
  #measureViewport(footer?: WmParts['footer']): ViewportMetrics {
    const view = this.#stage.ownerDocument.defaultView!
    const rect = this.#stage.getBoundingClientRect()
    const style = view.getComputedStyle(this.#stage)
    // Focusing a terminal trades stage space for the shortcut row without resizing the desktop.
    const stageHeight = Math.max(1, rect.height || view.innerHeight)
    const keys = footer && this.#coarse.matches ? footer.height() : 0
    const height = Math.round(stageHeight + keys)
    return {
      width: Math.max(1, Math.round(rect.width || view.innerWidth)),
      height,
      safeTop: cssPx(style.paddingTop),
      safeRight: cssPx(style.paddingRight),
      safeBottom: cssPx(style.paddingBottom),
      safeLeft: cssPx(style.paddingLeft),
      keyboardInsetBottom: height - Math.round(stageHeight),
      scale: Math.max(1, view.devicePixelRatio || 1),
      coarsePointer: this.#coarse.matches,
    }
  }
}
