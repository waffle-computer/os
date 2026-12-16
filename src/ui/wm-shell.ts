import type { CompositorWmPort } from '../compositor/host'
import {
  DismissReason,
  LAYOUT_CYCLE,
  LayerKind,
  LayoutMode,
  MAIN_OUTPUT,
  Presentation,
  WindowKind,
  WmChordAction,
  WmCommandKind,
  WmEngine,
  WmViews,
  type FrameClock,
  type KeyboardClient,
  type LayerEntry,
  type LayoutModeValue,
  type ViewportMetrics,
  type WmEffectsPort,
  type WmFrame,
} from '../wm'

const LAYOUT_LABELS: Readonly<Record<LayoutModeValue, string>> = {
  [LayoutMode.Floating]: 'Float',
  [LayoutMode.Scrolling]: 'Scroll',
  [LayoutMode.Tiling]: 'Tile',
}

const CONFIRM_CLIPBOARD_ACTION = 'confirm-clipboard'
const ACTIVE_CLASS = 'is-active'
const TERMINAL_RESTORE_PREFIX = 'term:'
const TERMINAL_ID_PREFIX = 'terminal-'

/** Engine effects (focus effects run after the frame is in the DOM) plus shell actions. */
export interface WmShellCallbacks extends WmEffectsPort {
  layoutApplied(): void
  newTerminal(): void
  confirmClipboard(): void
  keyboard(): KeyboardClient | null
}

export interface TerminalWindowOptions {
  readonly id: string
  readonly title: string
  readonly mount: HTMLElement
  /** The console terminal fills the stage behind other windows until moved. */
  readonly backdrop?: boolean
}

function frameClock(view: Window): FrameClock {
  return {
    requestFrame: (callback) => view.requestAnimationFrame(callback),
    cancelFrame: (handle) => view.cancelAnimationFrame(handle),
  }
}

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

/** Desktop wiring for the window manager: engine, views, and the layout toolbar. */
export class WmShell {
  readonly engine: WmEngine
  readonly views: WmViews
  /** What the compositor host drives the window manager through. */
  readonly compositorPort: CompositorWmPort
  readonly #stage: HTMLElement
  readonly #toolbar: HTMLElement
  readonly #copyReadyBtn: HTMLButtonElement
  readonly #layoutButtons = new Map<LayoutModeValue, HTMLButtonElement>()
  readonly #abort = new AbortController()

  constructor(stage: HTMLElement, overlayRoot: HTMLElement, callbacks: WmShellCallbacks) {
    this.#stage = stage
    const view = stage.ownerDocument.defaultView!
    const clock = frameClock(view)
    this.engine = new WmEngine(
      {
        configure: (id, size, states, force) => callbacks.configure(id, size, states, force),
        focusChanged: (id) => {
          this.engine.frame.flush()
          callbacks.focusChanged(id)
        },
        focusRefreshed: (id) => {
          this.engine.frame.flush()
          callbacks.focusRefreshed(id)
        },
        closeRequested: (id) => callbacks.closeRequested(id),
        layerDismissed: (layer, reason) => callbacks.layerDismissed(layer, reason),
      },
      { clock, viewport: this.#measureViewport() },
    )
    this.views = new WmViews({
      engine: this.engine,
      clock,
      client: () => callbacks.keyboard(),
      onNewTerminal: () => callbacks.newTerminal(),
      onLayoutApplied: () => callbacks.layoutApplied(),
    })
    this.compositorPort = {
      run: (commands) => this.engine.run(commands),
      registerMount: (id, element) => this.views.registerMount(id, element),
      unregisterMount: (id) => this.views.unregisterMount(id),
      registerLayerElement: (layerId, element, signal) =>
        this.views.registerLayerElement(layerId, element, signal),
      adopt: (windowId, edge) => this.views.adopt(windowId, edge),
    }
    const built = this.#buildToolbar(overlayRoot, callbacks)
    this.#toolbar = built.bar
    this.#copyReadyBtn = built.copyReadyBtn
    this.views.attachOutput(MAIN_OUTPUT, stage, this.#abort.signal)
    this.engine.frame.subscribe((frame) => this.#syncToolbar(frame), this.#abort.signal)
    this.#syncToolbar(this.engine.frame.get())
  }

  get mode(): LayoutModeValue {
    return this.engine.layoutOf(MAIN_OUTPUT) ?? LayoutMode.Floating
  }

  setPendingClipboard(hasPending: boolean): void {
    this.#copyReadyBtn.hidden = !hasPending
  }

  setLayout(layout: LayoutModeValue): void {
    this.engine.run([{ kind: WmCommandKind.SetLayout, output: MAIN_OUTPUT, layout }])
  }

  updateViewport(): void {
    const viewport = this.#measureViewport()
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
        backdrop: options.backdrop ?? false,
        focus: true,
      },
    ])
    this.engine.frame.flush()
  }

  removeWindow(id: string): void {
    this.engine.run([{ kind: WmCommandKind.RemoveWindow, id }])
    this.views.unregisterMount(id)
    this.engine.frame.flush()
  }

  focus(id: string): void {
    this.engine.run([{ kind: WmCommandKind.Focus, id }])
  }

  /** The confirm bar's pending requests live on the layer stack so `Escape` reaches them. */
  openConfirmLayer(id: string): void {
    this.engine.run([{ kind: WmCommandKind.OpenLayer, layer: confirmLayer(id) }])
  }

  closeConfirmLayer(id: string): void {
    this.engine.run([{ kind: WmCommandKind.DismissLayer, id, reason: DismissReason.Owner }])
  }

  dispose(): void {
    this.#abort.abort()
    this.#toolbar.remove()
  }

  #measureViewport(): ViewportMetrics {
    const view = this.#stage.ownerDocument.defaultView!
    const rect = this.#stage.getBoundingClientRect()
    return {
      width: Math.max(1, Math.round(rect.width || view.innerWidth)),
      height: Math.max(1, Math.round(rect.height || view.innerHeight)),
      safeTop: 0,
      safeRight: 0,
      safeBottom: 0,
      safeLeft: 0,
      keyboardInsetBottom: 0,
      scale: Math.max(1, view.devicePixelRatio || 1),
    }
  }

  #buildToolbar(
    overlayRoot: HTMLElement,
    callbacks: WmShellCallbacks,
  ): { readonly bar: HTMLElement; readonly copyReadyBtn: HTMLButtonElement } {
    const doc = overlayRoot.ownerDocument
    const signal = this.#abort.signal
    const bar = doc.createElement('div')
    bar.className = 'wos-wm-toolbar'
    bar.setAttribute('role', 'toolbar')
    bar.setAttribute('aria-label', 'Window manager controls')
    bar.hidden = true

    for (const layout of LAYOUT_CYCLE) {
      const btn = doc.createElement('button')
      btn.type = 'button'
      btn.className = 'wos-wm-btn'
      btn.dataset.layout = layout
      btn.textContent = LAYOUT_LABELS[layout]
      btn.addEventListener('click', () => this.setLayout(layout), { signal })
      this.#layoutButtons.set(layout, btn)
      bar.append(btn)
    }

    const newTerm = doc.createElement('button')
    newTerm.type = 'button'
    newTerm.className = 'wos-wm-btn wos-wm-new-term'
    newTerm.dataset.action = WmChordAction.NewTerminal
    newTerm.textContent = '+ Term'
    newTerm.addEventListener('click', () => callbacks.newTerminal(), { signal })
    bar.append(newTerm)

    const copyReadyBtn = doc.createElement('button')
    copyReadyBtn.type = 'button'
    copyReadyBtn.className = 'wos-wm-btn wos-wm-copy-ready'
    copyReadyBtn.dataset.action = CONFIRM_CLIPBOARD_ACTION
    copyReadyBtn.textContent = 'Copy ready'
    copyReadyBtn.hidden = true
    copyReadyBtn.addEventListener('click', () => callbacks.confirmClipboard(), { signal })
    bar.append(copyReadyBtn)
    overlayRoot.append(bar)
    return { bar, copyReadyBtn }
  }

  #syncToolbar(frame: WmFrame): void {
    const output = frame.outputs.get(MAIN_OUTPUT)
    if (!output) return
    const windows = output.windowIds.map((id) => frame.windows.get(id))
    const consoleOnly =
      output.layout === LayoutMode.Floating &&
      windows.length <= 1 &&
      windows.every((view) => view?.kind === WindowKind.Terminal)
    this.#toolbar.hidden = consoleOnly || output.presentation === Presentation.TabBar
    for (const [layout, btn] of this.#layoutButtons) {
      const active = layout === output.layout
      btn.classList.toggle(ACTIVE_CLASS, active)
      btn.setAttribute('aria-pressed', String(active))
    }
  }
}
