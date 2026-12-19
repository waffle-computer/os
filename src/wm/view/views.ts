import { DEFAULT_CARD_LOOK, type CardLookValue, type ResizeEdgeValue } from '../contract'
import type { ArrangeReport, RefusalValue } from '../engine/arrange'
import { WmCommandKind, type ArrangeCommand } from '../engine/commands'
import { draggable } from '../engine/drop'
import type { WmFrame } from '../engine/frame'
import { MAIN_OUTPUT } from '../engine/model'
import type { FrameClock, OutputStore } from '../engine/output'
import type { Platform } from '@shaulavo/hotkeys'
import {
  KeyboardRouter,
  type CancellableDrag,
  type KeyboardClient,
  type RouterEngine,
} from '../sensors/keyboard'
import { LayerElements, LayerSensor } from '../sensors/layers'
import { PointerSensor, type PointerWindows, type SensorTimers } from '../sensors/pointer'
import { Keymap, type HostedKeys } from '../sensors/shortcuts'
import type { CardFooter } from './card-frames'
import { FrameView } from './frames'
import type { Offset } from './motion'

export interface ViewEngine extends RouterEngine {
  readonly frame: OutputStore<WmFrame>
  /** Why `run` would refuse `command` now, or `null` when it would not. */
  check(command: ArrangeCommand): RefusalValue | null
}

export interface WmViewsOptions {
  readonly engine: ViewEngine
  readonly clock: FrameClock
  /** The focused Wayland client's keyboard, when a compositor runs. */
  readonly client: () => KeyboardClient | null
  readonly onNewTerminal: () => void
  /** Shows or hides the `/dev/console` panel (Desktop mode chord). */
  readonly onToggleConsole: () => void
  /**
   * The overview chord: the shell clears what it draws over the windows, then calls
   * `toggleOverview()`. `false` leaves the key to the page.
   */
  readonly onToggleOverview: () => boolean
  /** Runs after a frame moved, resized, showed or hid windows in the DOM. */
  readonly onLayoutApplied: () => void
  /** The pointer holds window `id` to move it, or let it go (`null`). */
  readonly onWindowHeld: (id: string | null) => void
  /** The screen under the output, which a phone's cards show under their window. */
  readonly footer: CardFooter
  /** Overrides the document's own timers (tests). */
  readonly timers?: SensorTimers
  /** Overrides the detected platform for shortcut matching and labels (tests). */
  readonly platform?: Platform
  /** Overrides the document's clock for motion, in ms (tests). */
  readonly now?: () => number
}

interface DocumentSensors {
  readonly pointer: PointerSensor
  readonly keys: HostedKeys
}

function windowTimers(doc: Document): SensorTimers {
  const view = doc.defaultView
  return {
    setTimer: (callback, ms) => view?.setTimeout(callback, ms) ?? 0,
    clearTimer: (handle) => view?.clearTimeout(handle),
  }
}

function documentNow(doc: Document): () => number {
  const performance = doc.defaultView?.performance
  return performance ? () => performance.now() : () => Date.now()
}

/**
 * The DOM side of the window manager: the mount registry, layer elements, one set of sensors
 * per document and one `FrameView` per attached output.
 */
export class WmViews {
  readonly layerElements = new LayerElements()
  /** The one keymap every document's keyboard router dispatches through. */
  readonly keymap: Keymap
  readonly #options: WmViewsOptions
  readonly #mounts = new Map<string, HTMLElement>()
  readonly #documents = new Map<Document, DocumentSensors>()
  readonly #views = new Map<string, FrameView>()
  #cardLook: CardLookValue = DEFAULT_CARD_LOOK

  constructor(options: WmViewsOptions) {
    this.#options = options
    this.keymap = new Keymap(options.platform)
  }

  /** How layers above the window manager bind keys on `doc`, once an output is attached there. */
  keys(doc: Document): HostedKeys | undefined {
    return this.#documents.get(doc)?.keys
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

  /** Opens or closes the phone overview; `false` where windows are not presented one at a time. */
  toggleOverview(): boolean {
    for (const view of this.#views.values()) {
      if (view.toggleOverview()) return true
    }
    return false
  }

  /**
   * Where the corner of a window's mount is on the page once nothing moves the window any more, or
   * `null` while it is not open.
   */
  restingPlace(id: string): Offset | null {
    this.#options.engine.frame.flush()
    for (const view of this.#views.values()) {
      const place = view.restingPlace(id)
      if (place) return place
    }
    return null
  }

  /** Announces what became of an arrange command, once its frame is drawn. */
  arranged(report: ArrangeReport): void {
    const { frame: output } = this.#options.engine
    output.flush()
    const frame = output.get()
    const at = frame.windows.get(report.command.id)?.output ?? MAIN_OUTPUT
    this.#views.get(at)?.arranged(report, frame)
  }

  /** How phones lay out the overview's cards, from now on. */
  setCardLook(look: CardLookValue): void {
    this.#cardLook = look
    for (const view of this.#views.values()) view.setCardLook(look)
  }

  /** Draws `outputId` into `root` and binds sensors to its document until `signal` aborts. */
  attachOutput(outputId: string, root: HTMLElement, signal: AbortSignal): FrameView {
    const { engine, clock } = this.#options
    const timers = this.#options.timers ?? windowTimers(root.ownerDocument)
    const view = new FrameView(
      root,
      outputId,
      this.#mounts,
      {
        run: (commands) => {
          engine.run(commands)
          engine.frame.flush()
        },
        allows: (command) => engine.check(command) === null,
        held: (id) => this.#options.onWindowHeld(id),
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
        shortcut: (command) => this.keymap.label(command),
        footer: this.#options.footer,
      },
      this.#cardLook,
      {
        requestFrame: (callback) => clock.requestFrame(callback),
        cancelFrame: (handle) => clock.cancelFrame(handle),
        now: this.#options.now ?? documentNow(root.ownerDocument),
        setTimer: (callback, ms) => timers.setTimer(callback, ms),
        clearTimer: (handle) => timers.clearTimer(handle),
      },
      signal,
    )
    this.#views.set(outputId, view)
    signal.addEventListener('abort', () => this.#views.delete(outputId), { once: true })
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
    const windows = this.#pointerWindows()
    const pointer = new PointerSensor(doc, { engine, windows, clock, timers }, signal)
    const router = new KeyboardRouter(
      doc,
      {
        engine,
        output: outputId,
        drags: [pointer, this.#gestures(doc)],
        client: this.#options.client,
        keymap: this.keymap,
        onNewTerminal: this.#options.onNewTerminal,
        onToggleConsole: this.#options.onToggleConsole,
        onToggleOverview: this.#options.onToggleOverview,
        arrangeTarget: () => this.#arrangeTarget(),
      },
      signal,
    )
    this.#documents.set(doc, { pointer, keys: router.keys })
    signal.addEventListener('abort', () => this.#documents.delete(doc), { once: true })
  }

  /** The windows of every output, as the pointer moves them. */
  #pointerWindows(): PointerWindows {
    const { frame: output } = this.#options.engine
    const viewOf = (id: string) => this.#views.get(output.get().windows.get(id)?.output ?? '')
    return {
      draggable: (id) => draggable(output.get(), id),
      lift: (id, press, pointer) => {
        // A window is picked up from where it is now, not from where it was a frame ago.
        output.flush()
        return viewOf(id)?.lift(id, press, pointer) ?? null
      },
      pressed: (id) => viewOf(id)?.holdStrip(),
      released: (panned) => {
        for (const view of this.#views.values()) view.releaseStrip(panned)
      },
    }
  }

  /** The card with keyboard focus in an open phone overview, or else the focused window. */
  #arrangeTarget(): string | null {
    // The overview may have closed since the last frame, or the card's window with it.
    this.#options.engine.frame.flush()
    for (const view of this.#views.values()) {
      const card = view.focusedCard
      if (card !== null) return card
    }
    return this.#options.engine.focusedId
  }

  /** The phone gestures of every output drawn on `doc`, as one drag. */
  #gestures(doc: Document): CancellableDrag {
    const views = () =>
      Array.from(this.#views.values()).filter((view) => view.element.ownerDocument === doc)
    return {
      get active() {
        return views().some((view) => view.gesturing)
      },
      cancel: () =>
        views()
          .map((view) => view.cancelGestures())
          .includes(true),
    }
  }
}
