import type { ResizeEdgeValue } from '../contract'
import { WmCommandKind } from '../engine/commands'
import type { WmFrame } from '../engine/frame'
import type { FrameClock, OutputStore } from '../engine/output'
import { KeyboardRouter, type KeyboardClient, type RouterEngine } from '../sensors/keyboard'
import { LayerElements, LayerSensor } from '../sensors/layers'
import { PointerSensor, type SensorTimers } from '../sensors/pointer'
import { FrameView } from './frames'

export interface ViewEngine extends RouterEngine {
  readonly frame: OutputStore<WmFrame>
}

export interface WmViewsOptions {
  readonly engine: ViewEngine
  readonly clock: FrameClock
  /** The focused Wayland client's keyboard, when a compositor runs. */
  readonly client: () => KeyboardClient | null
  readonly onNewTerminal: () => void
  /** Shows or hides the `/dev/console` panel (Desktop mode chord). */
  readonly onToggleConsole: () => void
  /** Runs after a frame moved, resized, showed or hid windows in the DOM. */
  readonly onLayoutApplied: () => void
  /** Overrides the document's own timers (tests). */
  readonly timers?: SensorTimers
}

interface DocumentSensors {
  readonly pointer: PointerSensor
}

function windowTimers(doc: Document): SensorTimers {
  const view = doc.defaultView
  return {
    setTimer: (callback, ms) => view?.setTimeout(callback, ms) ?? 0,
    clearTimer: (handle) => view?.clearTimeout(handle),
  }
}

/**
 * The DOM side of the window manager: the mount registry, layer elements, one set of sensors
 * per document and one `FrameView` per attached output.
 */
export class WmViews {
  readonly layerElements = new LayerElements()
  readonly #options: WmViewsOptions
  readonly #mounts = new Map<string, HTMLElement>()
  readonly #documents = new Map<Document, DocumentSensors>()

  constructor(options: WmViewsOptions) {
    this.#options = options
  }

  /** Window owners register their DOM node before dispatching `AddWindow`. */
  registerMount(id: string, element: HTMLElement): void {
    this.#mounts.set(id, element)
  }

  /** …and unregister it after `RemoveWindow`. */
  unregisterMount(id: string): void {
    this.#mounts.delete(id)
  }

  registerLayerElement(layerId: string, element: HTMLElement, signal: AbortSignal): void {
    this.layerElements.register(layerId, element, signal)
  }

  /** Draws `outputId` into `root` and binds sensors to its document until `signal` aborts. */
  attachOutput(outputId: string, root: HTMLElement, signal: AbortSignal): FrameView {
    const { engine } = this.#options
    const view = new FrameView(
      root,
      outputId,
      this.#mounts,
      {
        focus: (id) => engine.run([{ kind: WmCommandKind.Focus, id }]),
        close: (id) => engine.run([{ kind: WmCommandKind.Close, id }]),
        // A window is focused before it fills the output, so it never fills it from behind.
        toggle: (id, state) =>
          engine.run([
            { kind: WmCommandKind.Focus, id },
            { kind: WmCommandKind.ToggleState, id, state },
          ]),
        newTerminal: () => this.#options.onNewTerminal(),
        focusedId: () => engine.focusedId,
        layoutApplied: () => this.#options.onLayoutApplied(),
      },
      signal,
    )
    this.#bindDocument(root.ownerDocument, outputId, signal)
    engine.frame.subscribe((frame) => view.render(frame), signal)
    view.render(engine.frame.get())
    return view
  }

  /** Starts a client-requested move (`edge === null`) or resize on a still-pressed pointer. */
  adopt(windowId: string, edge: ResizeEdgeValue | null): boolean {
    for (const sensors of this.#documents.values()) {
      if (sensors.pointer.pointerDown) return sensors.pointer.adopt(windowId, edge)
    }
    return false
  }

  #bindDocument(doc: Document, outputId: string, signal: AbortSignal): void {
    if (this.#documents.has(doc)) return
    const { engine, clock } = this.#options
    new LayerSensor(doc, engine, this.layerElements, signal)
    const timers = this.#options.timers ?? windowTimers(doc)
    const pointer = new PointerSensor(doc, { engine, clock, timers }, signal)
    new KeyboardRouter(
      doc,
      {
        engine,
        output: outputId,
        pointer,
        client: this.#options.client,
        onNewTerminal: this.#options.onNewTerminal,
        onToggleConsole: this.#options.onToggleConsole,
      },
      signal,
    )
    this.#documents.set(doc, { pointer })
    signal.addEventListener('abort', () => this.#documents.delete(doc), { once: true })
  }
}
