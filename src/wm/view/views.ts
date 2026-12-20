import { DEFAULT_CARD_LOOK, type CardLookValue, type ResizeEdgeValue } from '../contract'
import type { ArrangeReport, RefusalValue } from '../engine/arrange'
import { WmCommandKind, type ArrangeCommand } from '../engine/commands'
import { draggable } from '../engine/drop'
import { DismissReason, OVERVIEW_LAYER } from '../engine/layers'
import type { WmFrame } from '../engine/frame'
import { MAIN_OUTPUT } from '../engine/model'
import type { FrameClock, OutputStore } from '../engine/output'
import type { Platform } from '@shaulavo/hotkeys'
import { KeyboardRouter, type KeyboardClient, type RouterEngine } from '../sensors/keyboard'
import { LayerElements, LayerSensor } from '../sensors/layers'
import { PointerSensor, type PointerWindows, type SensorTimers } from '../sensors/pointer'
import { Keymap, type HostedKeys } from '../sensors/shortcuts'
import { attach, presentations, type WmOutput } from './attachment'
import { FrameView, type WindowPlace } from './frames'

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
  /** Overrides the document's own timers (tests). */
  readonly timers?: SensorTimers
  /** Overrides the detected platform for shortcut matching and labels (tests). */
  readonly platform?: Platform
  /** Overrides the document's clock for motion, in ms (tests). */
  readonly now?: () => number
}

interface DocumentSensors {
  readonly signal: AbortSignal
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
  readonly #registered = new WeakSet<HTMLElement>()
  readonly #documents = new Map<Document, DocumentSensors>()
  readonly #views = new Map<string, FrameView>()
  #cardLook: CardLookValue = DEFAULT_CARD_LOOK

  constructor(options: WmViewsOptions) {
    this.#options = options
    this.keymap = new Keymap(options.platform)
  }

  /** How layers above the window manager bind keys on `doc`, once an output is attached there. */
  keys(doc: Document): HostedKeys | undefined {
    const sensors = this.#documents.get(doc)
    return sensors?.signal.aborted ? undefined : sensors?.keys
  }

  /** Window owners register their DOM node before dispatching `AddWindow`. */
  registerMount(id: string, element: HTMLElement): void {
    if (this.#mounts.has(id) || this.#registered.has(element)) {
      throw new Error(`Mount or window already registered: ${id}`)
    }
    this.#mounts.set(id, element)
    this.#registered.add(element)
  }

  /** …and unregister it after `RemoveWindow`. */
  unregisterMount(id: string, element: HTMLElement): void {
    if (this.#mounts.get(id) !== element) return
    this.#mounts.delete(id)
    this.#registered.delete(element)
    for (const view of this.#views.values()) view.retireMount(id, element)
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

  /** Where a window's mount is on the page, or `null` while the window is not open. */
  placeOf(id: string): WindowPlace | null {
    this.#options.engine.frame.flush()
    for (const view of this.#views.values()) {
      const place = view.placeOf(id)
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

  get cardLook(): CardLookValue {
    return this.#cardLook
  }

  /** How phones lay out the overview's cards, from now on. */
  setCardLook(look: CardLookValue): void {
    this.#cardLook = look
    for (const view of this.#views.values()) view.setCardLook(look)
  }

  /** Reserve an engine output and its document. Presentation can come and go independently. */
  attachOutput(id: string, root: HTMLElement, signal: AbortSignal): WmOutput {
    const { engine } = this.#options
    const doc = root.ownerDocument
    return attach(engine, id, doc, signal, (lifetime) => {
      const view = this.#createView(id, root, lifetime)
      this.#views.set(id, view)
      const output = presentations(lifetime, (parts, binding) => {
        const roots = [root].concat(parts.inputRoots ?? [])
        if (roots.some((el) => el.ownerDocument !== doc))
          throw new Error('Input root in another document')
        view.present(parts, this.#cardLook, binding)
        const keys = this.#bindDocument(doc, id, view, binding, roots, parts.pageKeys ?? false)
        view.decorate(parts, keys, binding)
        binding.throwIfAborted()
        view.render(engine.frame.get(), true)
        return keys
      })
      lifetime.addEventListener(
        'abort',
        () => {
          if (this.#views.get(id) === view) this.#views.delete(id)
          view.dispose()
        },
        { once: true },
      )
      engine.frame.subscribe((frame) => view.render(frame), lifetime)
      return output
    })
  }

  #createView(outputId: string, root: HTMLElement, lifetime: AbortSignal): FrameView {
    const { engine, clock } = this.#options
    const timers = this.#options.timers ?? windowTimers(root.ownerDocument)
    return new FrameView(
      root,
      outputId,
      this.#mounts,
      lifetime,
      {
        run: (commands) => {
          engine.run(commands)
          engine.frame.flush()
        },
        allows: (command) => engine.check(command) === null,
        held: (id) => this.#options.onWindowHeld(id),
        takeActivation: (event, hit) =>
          this.#documents.get(root.ownerDocument)?.pointer.takeActivation(event, hit) ?? false,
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
      {
        requestFrame: (callback) => clock.requestFrame(callback),
        cancelFrame: (handle) => clock.cancelFrame(handle),
        now: this.#options.now ?? documentNow(root.ownerDocument),
        setTimer: (callback, ms) => timers.setTimer(callback, ms),
        clearTimer: (handle) => timers.clearTimer(handle),
      },
    )
  }

  /** Starts a client-requested move (`edge === null`) or resize on a still-pressed pointer. */
  adopt(windowId: string, edge: ResizeEdgeValue | null): boolean {
    for (const sensors of this.#documents.values()) {
      if (!sensors.signal.aborted && sensors.pointer.pointerDown)
        return sensors.pointer.adopt(windowId, edge)
    }
    return false
  }

  #bindDocument(
    doc: Document,
    outputId: string,
    view: FrameView,
    signal: AbortSignal,
    roots: readonly HTMLElement[],
    pageKeys: boolean,
  ): HostedKeys {
    const { engine, clock } = this.#options
    new LayerSensor(doc, engine, this.layerElements, signal)
    const timers = this.#options.timers ?? windowTimers(doc)
    const windows = this.#pointerWindows(view, signal)
    const pointer = new PointerSensor(doc, { engine, windows, clock, timers }, signal)
    const router = new KeyboardRouter(
      doc,
      {
        engine,
        output: outputId,
        roots,
        pageKeys,
        layers: this.layerElements,
        drags: [
          pointer,
          {
            get active() {
              return view.gesturing
            },
            cancel: () => view.cancelGestures(),
          },
        ],
        client: this.#options.client,
        keymap: this.keymap,
        onNewTerminal: this.#options.onNewTerminal,
        onToggleConsole: this.#options.onToggleConsole,
        onToggleOverview: this.#options.onToggleOverview,
        arrangeTarget: () => this.#arrangeTarget(view, signal),
      },
      signal,
    )
    const sensors = { pointer, keys: router.keys, signal }
    this.#documents.set(doc, sensors)
    signal.addEventListener(
      'abort',
      () => {
        if (this.#documents.get(doc) === sensors) this.#documents.delete(doc)
        if (outputId === MAIN_OUTPUT) engine.afterRun(() => this.#closeOverview())
      },
      { once: true },
    )
    return router.keys
  }

  #closeOverview(): void {
    const { engine } = this.#options
    if (!engine.layers.includes(OVERVIEW_LAYER)) return
    engine.run([
      { kind: WmCommandKind.DismissLayer, id: OVERVIEW_LAYER.id, reason: DismissReason.Owner },
    ])
    engine.frame.flush()
  }

  #pointerWindows(view: FrameView, signal: AbortSignal): PointerWindows {
    const { frame: output } = this.#options.engine
    return {
      hit: (target) => view.hit(target),
      draggable: (id) => draggable(output.get(), id),
      lift: (hit, press, pointer) => {
        // A window is picked up from where it is now, not from where it was a frame ago.
        output.flush()
        if (signal.aborted || view.hit(hit.element) !== hit) return null
        return view.lift(hit.windowId, press, pointer)
      },
      pressed: () => view.holdStrip(),
      released: (panned) => view.releaseStrip(panned),
    }
  }

  /** The card with keyboard focus in an open phone overview, or else the focused window. */
  #arrangeTarget(view: FrameView, signal: AbortSignal): string | null {
    // The overview may have closed since the last frame, or the card's window with it.
    this.#options.engine.frame.flush()
    if (signal.aborted) return null
    return view.focusedCard ?? this.#options.engine.focusedId
  }
}
