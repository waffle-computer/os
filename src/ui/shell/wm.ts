import type { CompositorWmPort } from '../../compositor/host'
import {
  DismissReason,
  LayoutMode,
  MAIN_OUTPUT,
  WindowKind,
  WmCommandKind,
  WmEngine,
  WmViews,
  type WmOutput,
  type WmParts,
  type OutputDrop,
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
import { DesktopOutputs, measureViewport, type DesktopOutput } from './outputs'
import type { SecondaryDesktopDocument } from '../desktop-document'

const TERMINAL_RESTORE_PREFIX = 'term:'
const TERMINAL_ID_PREFIX = 'terminal-'

/** Engine effects (focus effects run after the frame is in the DOM) plus shell actions. */
export interface ShellWmCallbacks extends Omit<WmEffectsPort, 'arranged'> {
  layoutApplied(): void
  /** The pointer holds window `id` to move it, or let it go (`null`). */
  windowHeld(id: string | null): void
  newTerminal(output: string): void
  canTransfer(id: string, mount: HTMLElement): boolean
  outputDrop(drop: OutputDrop): void
  toggleConsole(): void
  /** The overview chord; `false` leaves the key to the page. */
  toggleOverview(): boolean
  keyboard(): KeyboardClient | null
}

export interface TerminalWindowOptions {
  readonly id: string
  readonly title: string
  readonly mount: HTMLElement
  readonly output: string
  /** Defaults to true. */
  readonly focus?: boolean
}

const COARSE_POINTER_QUERY = '(any-pointer: coarse)'

function sameObservedViewport(
  entries: readonly ResizeObserverEntry[] | undefined,
  last: ViewportMetrics,
  stage: HTMLElement,
  coarse: boolean,
): boolean {
  const entry = entries?.at(-1)
  if (!entry?.contentRect) return false
  const view = stage.ownerDocument.defaultView
  const scale = Math.max(1, view?.devicePixelRatio ?? 1)
  if (coarse !== last.coarsePointer || scale !== last.scale) return false
  const border = entry.borderBoxSize?.[0]
  const content = entry.contentRect
  const width = Math.round(border ? border.inlineSize : content.width)
  const height = Math.round(border ? border.blockSize : content.height)
  const lastStageHeight = last.height - last.keyboardInsetBottom
  if (width !== last.width || height !== lastStageHeight) return false
  const expectedContentWidth = Math.max(0, last.width - Math.round(last.safeLeft + last.safeRight))
  const expectedContentHeight = Math.max(
    0,
    lastStageHeight - Math.round(last.safeTop + last.safeBottom),
  )
  return (
    Math.round(content.width) === expectedContentWidth &&
    Math.round(content.height) === expectedContentHeight
  )
}

/** The window manager as the shell uses it: one engine, its views and the compositor port. */
export class ShellWm {
  readonly outputs: DesktopOutputs
  #parts?: WmParts
  #stockFrame = false
  #presentation?: AbortSignal
  #viewport: ViewportMetrics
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
    this.outputs = new DesktopOutputs(stage, signal)
    const { clock } = this.outputs
    this.#viewport = measureViewport(stage, this.#coarse.matches)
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
      { clock, viewport: this.#viewport, shell, titleBarHeightPx },
    )
    this.views = new WmViews({
      engine: this.engine,
      clock,
      client: () => callbacks.keyboard(),
      onNewTerminal: (output) => callbacks.newTerminal(output),
      readViewport: (output) => this.outputs.read(output),
      canTransfer: (id, mount) => callbacks.canTransfer(id, mount),
      onOutputDrop: (drop) => callbacks.outputDrop(drop),
      onToggleConsole: () => callbacks.toggleConsole(),
      onToggleOverview: () => callbacks.toggleOverview(),
      onLayoutApplied: () => callbacks.layoutApplied(),
      onWindowHeld: (id) => callbacks.windowHeld(id),
    })
    this.compositorPort = {
      run: (commands) => this.engine.run(commands),
      presentationSignal: () => this.#presentation,
      output: (secondary) => this.#outputFor(secondary),
      registered: (id, mount) => this.views.registered(id, mount),
      reserveMove: (id, source, output, target, refuse) => {
        if (!this.#stockFrame) return null
        const from = this.engine.get(id)?.output
        const origin = from && this.outputs.get(from)
        const destination = this.outputs.get(output)
        if (!origin || !destination || !origin.current() || !destination.current()) return null
        if (
          !origin.stage.contains(source) ||
          target.ownerDocument !== destination.stage.ownerDocument
        )
          return null
        return this.views.reserveMove(id, source, output, target, refuse)
      },
      reserveCold: (command, mount) =>
        this.#stockFrame ? this.views.reserveCold(command, mount) : null,
      registerMount: (id, element) => this.views.registerMount(id, element),
      unregisterMount: (id, element) => this.views.unregisterMount(id, element),
      registerLayerElement: (layerId, element, signal) =>
        this.views.registerLayerElement(layerId, element, signal),
      adopt: (windowId, edge) => this.views.adopt(windowId, edge),
      placeOf: (windowId) => this.views.placeOf(windowId),
      clock,
      observeDesktops: (listener, stop) => this.outputs.observeDesktops(listener, stop),
      outputOf: (windowId) => {
        const output = this.engine.get(windowId)?.output
        return output && this.outputs.get(output)?.current() ? output : undefined
      },
    }
    this.#output = this.views.attachOutput(MAIN_OUTPUT, stage, signal)
  }

  present(parts: WmParts, signal: AbortSignal, stockFrame = false): void {
    this.#output.present(parts, signal)
    this.#parts = parts
    this.#stockFrame = stockFrame
    this.#presentation = signal
    signal.addEventListener(
      'abort',
      () => {
        if (this.#presentation !== signal) return
        this.#presentation = undefined
        this.#parts = undefined
        this.#stockFrame = false
      },
      { once: true },
    )
    signal.throwIfAborted()
    const stage = this.#stage
    // The top bar and the confirm bar share `<main>` with the stage, so the stage resizes
    // without a window resize when either appears.
    const fit = () => {
      if (!signal.aborted) this.updateViewport(parts.footer)
    }
    const resize = new ResizeObserver((entries) => {
      if (signal.aborted) return
      if (sameObservedViewport(entries, this.#viewport, stage, this.#coarse.matches)) return
      this.updateViewport(parts.footer)
    })
    resize.observe(stage)
    signal.addEventListener('abort', () => resize.disconnect(), { once: true })
    this.#coarse.addEventListener('change', fit, { signal })
  }

  attachDesktop(child: SecondaryDesktopDocument) {
    if (!this.#parts) throw new Error('No shell presentation')
    return this.outputs.attach(child, this.engine, this.views, this.#parts)
  }

  get layout(): LayoutModeValue {
    return this.engine.layoutOf(MAIN_OUTPUT) ?? LayoutMode.Floating
  }

  /** Opens or closes the phone overview; `false` where windows are not presented one at a time. */
  toggleOverview(): boolean {
    return this.views.toggleOverview()
  }

  setLayout(layout: LayoutModeValue, output = MAIN_OUTPUT): void {
    this.engine.run([{ kind: WmCommandKind.SetLayout, output, layout }])
  }

  updateViewport(footer: WmParts['footer'] | undefined): void {
    const viewport = measureViewport(this.#stage, this.#coarse.matches, footer)
    this.#viewport = viewport
    this.engine.run([{ kind: WmCommandKind.SetViewport, output: MAIN_OUTPUT, viewport }])
  }

  setNewTerminalAvailable(available: boolean): void {
    this.views.setNewTerminalAvailable(available)
  }

  setConsoleAvailable(available: boolean): void {
    this.engine.run([{ kind: WmCommandKind.SetConsoleAvailable, available }])
  }

  /** Registers the terminal's mount before adding its window. */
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
        output: options.output,
        restoreKey: `${TERMINAL_RESTORE_PREFIX}${ordinal}`,
        title: options.title,
        focus: options.focus,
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

  #outputFor(secondary: boolean): DesktopOutput | undefined {
    if (!secondary) return this.outputs.main
    for (const id of this.engine.frame.get().outputs.keys()) {
      if (id !== MAIN_OUTPUT) return this.outputs.get(id)
    }
    return undefined
  }
}
