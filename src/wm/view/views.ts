import {
  DEFAULT_CARD_LOOK,
  WindowKind,
  type CardLookValue,
  type ResizeEdgeValue,
  type WindowRect,
} from '../contract'
import type { ArrangeReport, RefusalValue } from '../engine/arrange'
import type { WmEngine } from '../engine/engine'
import {
  WmCommandKind,
  type AddWindowCommand,
  type ArrangeCommand,
  type WmCommand,
} from '../engine/commands'
import { draggable } from '../engine/drop'
import type { WindowView } from '../engine/frame'
import { DismissReason, OVERVIEW_LAYER } from '../engine/layers'
import type { Point } from '../engine/geometry'
import { MAIN_OUTPUT } from '../engine/model'
import type { FrameClock } from '../engine/output'
import type { Platform } from '@shaulavo/hotkeys'
import type { CatalogueEntry } from '../sensors/catalogue'
import { backgroundLayers, ExclusiveInput } from '../sensors/exclusive-input'
import { KeyboardRouter, type KeyboardClient, type RouterEngine } from '../sensors/keyboard'
import { LayerElements, LayerSensor } from '../sensors/layers'
import {
  PointerSensor,
  type DragPoint,
  type PointerWindows,
  type SensorTimers,
} from '../sensors/pointer'
import { Keymap, type HostedKeys } from '../sensors/shortcuts'
import { attach, presentations, type WmOutput } from './attachment'
import { bounds, OutputDrag, type OutputDragOptions } from './output-drag'
import { FrameView, type WindowPlace } from './frames'

export const MoveRefusal = { Solved: 'solved', Placed: 'placed' } as const
export type MoveRefusalValue = (typeof MoveRefusal)[keyof typeof MoveRefusal]

interface Registration {
  readonly key: symbol
  /** A client can outlive the operation picked up from this mount. */
  pickup?: symbol
  /** Only the unfocused member of a reserved pair has a control registration. */
  readonly control?: Registration
  readonly mounted?: () => boolean
}

interface MovingMount {
  readonly mount: HTMLElement
  readonly current: () => boolean
  readonly release: () => void
}

export interface ViewEngine extends RouterEngine {
  readonly prepareMove?: WmEngine['prepareMove']
  readonly prepareCold?: WmEngine['prepareCold']
  /** Why `run` would refuse `command` now, or `null` when it would not. */
  check(command: ArrangeCommand): RefusalValue | null
  previewFloating(id: string, destination: string, corner: Point): WindowRect | null
}

export interface WmViewsOptions extends OutputDragOptions {
  readonly engine: ViewEngine
  readonly clock: FrameClock
  /** The focused Wayland client's keyboard, when a compositor runs. */
  readonly client: () => KeyboardClient | null
  readonly onNewTerminal: (output: string) => void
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
  readonly router: KeyboardRouter
}

function subscribe<Args extends unknown[]>(
  listeners: Set<(...args: Args) => void>,
  listener: (...args: Args) => void,
  signal: AbortSignal,
): void {
  signal.throwIfAborted()
  const notify = (...args: Args) => {
    if (!signal.aborted) listener(...args)
  }
  listeners.add(notify)
  signal.addEventListener('abort', () => listeners.delete(notify), { once: true })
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
  #userCommands?: { run: WmEngine['run']; signal: AbortSignal }
  readonly #mounts = new Map<string, HTMLElement>()
  #reserved?: { id: string; mount: HTMLElement }
  readonly #registered = new WeakMap<HTMLElement, Registration>()
  readonly #exclusive = new ExclusiveInput()
  readonly #documents = new Map<Document, DocumentSensors>()
  readonly #views = new Map<string, FrameView>()
  #cardLook: CardLookValue = DEFAULT_CARD_LOOK
  #newTerminalAvailable = true
  readonly #terminalListeners = new Set<() => void>()
  readonly #shownListeners = new Set<(id: string) => void>()
  readonly #mountListeners = new Set<(id: string) => void>()

  constructor(options: WmViewsOptions) {
    this.#options = options
    this.keymap = new Keymap(options.platform)
  }

  /** All attached outputs use one command owner for the current boot. */
  bindUserCommands(run: WmEngine['run'], signal: AbortSignal): void {
    signal.throwIfAborted()
    if (this.#userCommands && !this.#userCommands.signal.aborted)
      throw new Error('Window commands are already bound')
    const binding = { run, signal }
    this.#userCommands = binding
    signal.addEventListener(
      'abort',
      () => {
        if (this.#userCommands === binding) this.#userCommands = undefined
      },
      { once: true },
    )
  }

  /** Keep compound gestures in one synchronous solve, including during focus effects. */
  readonly runUserCommands: WmEngine['run'] = (batch) => {
    const binding = this.#userCommands
    if (!binding) return this.#options.engine.run(batch)
    if (!binding.signal.aborted) binding.run(batch)
  }

  /** Selecting a task can leave the phone overview and switch desktops in one solve. */
  focusCommands({ id, output, workspaceId }: WindowView): readonly WmCommand[] {
    const commands: WmCommand[] = []
    if (this.#options.engine.layers.some((layer) => layer.id === OVERVIEW_LAYER.id))
      commands.push({
        kind: WmCommandKind.DismissLayer,
        id: OVERVIEW_LAYER.id,
        reason: DismissReason.Owner,
      })
    commands.push(
      { kind: WmCommandKind.SelectWorkspace, output, workspaceId },
      { kind: WmCommandKind.Focus, id },
    )
    return commands
  }

  /** How layers above the window manager bind keys on `doc`, once an output is attached there. */
  keys(doc: Document): HostedKeys | undefined {
    const sensors = this.#documents.get(doc)
    return sensors?.signal.aborted ? undefined : sensors?.router.keys
  }

  /** Check before taking focus for a command. Dispatch checks again after any focus effects. */
  canExecuteCommand(doc: Document): boolean {
    if (this.#exclusive.active || !this.#options.engine.canRunImmediately) return false
    const sensors = this.#documents.get(doc)
    return Boolean(sensors && !sensors.signal.aborted)
  }

  /** Dispatch after dismissing the launcher. A window command needs its original focused client. */
  executeCommand(doc: Document, command: CatalogueEntry['id'], target: string | null): boolean {
    if (!this.canExecuteCommand(doc)) return false
    return this.#documents.get(doc)!.router.commands.execute(command, target)
  }

  /** Yield every output to a native DOM subtree. Pass null to resume normal routing. */
  setExclusiveInput(root: HTMLElement | null): void {
    if (!this.#exclusive.set(root) || !root) return
    for (const view of this.#views.values()) view.stopMotion()
    for (const [doc, { signal }] of this.#documents) this.#exclusive.bind(doc, signal)
    for (const { pointer, router } of this.#documents.values()) {
      pointer.suspend()
      router.suspend()
    }
  }

  /** Window owners register their DOM node before dispatching `AddWindow`. */
  registerMount(id: string, element: HTMLElement): void {
    if (
      this.#mounts.has(id) ||
      this.#registered.has(element) ||
      this.#reserved?.id === id ||
      this.#reserved?.mount === element
    ) {
      throw new Error(`Mount or window already registered: ${id}`)
    }
    this.#mounts.set(id, element)
    this.#registered.set(element, { key: Symbol() })
    this.#mountChanged(id)
  }

  /** A recovery can exchange registrations without publishing another engine frame. */
  onMountChange(listener: (id: string) => void, signal: AbortSignal): void {
    subscribe(this.#mountListeners, listener, signal)
  }

  #mountChanged(id: string) {
    for (const notify of Array.from(this.#mountListeners)) notify(id)
  }

  /** One registration lifetime. A remapped client can reuse both its id and its element. */
  mountKey(id: string): symbol | undefined {
    const mount = this.#mounts.get(id)
    return mount && this.#registered.get(mount)?.key
  }

  /** Retire a held drag or deferred drop without replacing the registered window. */
  invalidateOutputDrops(id: string, mount: HTMLElement): void {
    if (this.#mounts.get(id) !== mount) return
    const registration = this.#registered.get(mount)
    if (registration) registration.pickup = undefined
  }

  registered(id: string, mount: HTMLElement): string | undefined {
    const output = this.#options.engine.get(id)?.output
    if (!output || this.#mounts.get(id) !== mount) return undefined
    const token = this.#registered.get(mount)
    if (!token || !this.#views.get(output)?.mounted(id, mount)) return undefined
    if (token.mounted && !token.mounted()) return undefined
    return output
  }

  reserveCold(command: AddWindowCommand, mount: HTMLElement) {
    if (this.#mounts.has(command.id)) return null
    const solved = this.#options.engine.prepareCold?.(command)
    if (!solved) return null
    return this.#reserve(command.id, mount, solved, command.focus === false)
  }

  reserveMove(
    id: string,
    source: HTMLElement,
    output: string,
    target: HTMLElement,
    refuse?: MoveRefusalValue,
  ) {
    const { engine } = this.#options
    const from = this.registered(id, source)
    const token = this.#registered.get(source)
    if (!from || !token?.control || from === output) return null
    const origin = this.#views.get(from)
    const before = engine.frame.get()
    const control = before.focusedId && this.mountOf(before.focusedId)
    if (!control || this.#registered.get(control) !== token.control) return null
    const doc = source.ownerDocument
    const focus = doc.activeElement
    if (!origin?.canPlace(before) || source.contains(focus) || target.ownerDocument === doc)
      return null
    const solved = engine.prepareMove?.(id, output)
    if (!solved || refuse === MoveRefusal.Solved) return null
    const moving = {
      mount: source,
      current: () =>
        this.#registered.get(source) === token &&
        origin.canPlace(before) &&
        origin.mounted(id, source) &&
        doc.activeElement === focus,
      release: () => origin.releaseMove(id, source),
    }
    return this.#reserve(id, target, solved, true, moving, refuse)
  }

  /** A declined bitmap never registers the mount or reaches the frame store. */
  #reserve(
    id: string,
    mount: HTMLElement,
    solved: NonNullable<ReturnType<WmEngine['prepareCold']>>,
    movable: boolean,
    moving?: MovingMount,
    refuse?: MoveRefusalValue,
  ) {
    if (this.#reserved || this.#registered.has(mount) || this.#pressed()) return null
    const window = solved.frame.windows.get(id)
    if (!window?.visible) return null
    const output = window.output
    const view = this.#views.get(output)
    const doc = mount.ownerDocument
    const sensors = this.#documents.get(doc)
    if (!view || !sensors || sensors.signal.aborted) return null
    const { engine } = this.#options
    const before = engine.frame.get()
    const focus = doc.activeElement
    const control = movable ? before.focusedId : null
    const prior = control ? this.mountOf(control) : undefined
    const token = prior && this.#registered.get(prior)
    if (movable && !token?.mounted) return null
    const main = this.#views.get(MAIN_OUTPUT)
    const placed = view.prepareMount(before, window, mount)
    if (!placed) return null
    const registration = { key: Symbol(), id, mount, control: token, mounted: placed.mounted }
    this.#reserved = registration
    const discard = () => {
      if (this.#reserved !== registration) return
      this.#reserved = undefined
      placed.discard()
    }
    const eligible = () => {
      if (sensors.signal.aborted || this.#views.get(output) !== view || this.#pressed())
        return false
      if (this.#reserved !== registration || !solved.current() || !placed.attached()) return false
      if (doc.activeElement !== focus || (moving && !moving.current())) return false
      if (!control) return true
      if (!prior || !token || this.#registered.get(prior) !== token) return false
      return main?.mounted(control, prior) === true
    }
    const current = () => {
      if (sensors.signal.aborted || this.#views.get(output) !== view) return false
      if (this.#registered.get(mount) === registration) return this.registered(id, mount) === output
      if (!eligible() || !placed.current()) return false
      if (moving && this.registered(id, moving.mount) === undefined) return false
      return !control || Boolean(prior && this.registered(control, prior) === MAIN_OUTPUT)
    }
    // Failure in the runtime after validation has no installed callback. Never retain the slot.
    queueMicrotask(discard)
    if (!current() || refuse === MoveRefusal.Placed) {
      discard()
      return null
    }
    return {
      current,
      discard,
      commit: () => {
        // The runtime validated geometry before consuming the bitmap. No layout reads here.
        if (!eligible()) {
          discard()
          return false
        }
        this.#reserved = undefined
        if (moving) this.#registered.delete(moving.mount)
        this.#mounts.set(id, mount)
        this.#registered.set(mount, registration)
        moving?.release()
        moving = undefined
        placed.promote()
        solved.commit()
        this.#mountChanged(id)
        return true
      },
    }
  }

  #pressed(): boolean {
    for (const { pointer } of this.#documents.values()) {
      if (pointer.pointerDown || pointer.active) return true
    }
    return false
  }

  mountOf(id: string): HTMLElement | undefined {
    return this.#mounts.get(id)
  }

  /** Mount after the engine has moved the window, even if effects already flushed that frame. */
  refreshMount(id: string, expected: HTMLElement): boolean {
    const registration = this.#registered.get(expected)
    const { engine } = this.#options
    const output = engine.get(id)?.output
    if (!registration || output === undefined || this.mountOf(id) !== expected) return false
    const view = this.#views.get(output)
    if (!view || view.layer.ownerDocument !== expected.ownerDocument) return false
    const current = () =>
      this.#registered.get(expected) === registration &&
      this.#views.get(output) === view &&
      engine.get(id)?.output === output
    engine.frame.flush()
    if (!current()) return false
    view.render(engine.frame.get(), true)
    return current() && view.mounted(id, expected)
  }

  /** Retire only the expected registration. Disposers may register its successor. */
  unregisterMount(id: string, element: HTMLElement): boolean {
    if (this.#mounts.get(id) !== element) return false
    this.#mounts.delete(id)
    this.#registered.delete(element)
    for (const view of this.#views.values()) view.retireMount(id, element)
    this.#mountChanged(id)
    return true
  }

  registerLayerElement(layerId: string, element: HTMLElement, signal: AbortSignal): void {
    this.layerElements.register(layerId, element, signal)
  }

  /** Opens or closes the phone overview; `false` where windows are not presented one at a time. */
  toggleOverview(): boolean {
    if (this.#exclusive.active) return false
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

  get newTerminalAvailable(): boolean {
    return this.#newTerminalAvailable
  }

  /**
   * Whether the user sees window `id`, or can at any moment: one that is not hidden or covered by
   * another, one elsewhere in the Scrolling strip, and one beside the app whose handle is pressed.
   */
  isShown(id: string): boolean {
    return Array.from(this.#views.values()).some((view) => view.shown(id))
  }

  /** Runs after `isShown` may have changed for window `id`, and before the browser paints it. */
  onShownChange(listener: (id: string) => void, signal: AbortSignal): void {
    subscribe(this.#shownListeners, listener, signal)
  }

  /** A power request can disable launching before any window or layer changes. */
  onNewTerminalAvailabilityChange(listener: () => void, signal: AbortSignal): void {
    subscribe(this.#terminalListeners, listener, signal)
  }

  /** Update all outputs, including presentations mounted after this change. */
  setNewTerminalAvailable(available: boolean): void {
    if (available === this.#newTerminalAvailable) return
    this.#newTerminalAvailable = available
    for (const view of this.#views.values())
      view.setNewTerminalAvailable(this.#newTerminalAvailable)
    for (const notify of Array.from(this.#terminalListeners)) notify()
  }

  #newTerminal(output: string): boolean {
    if (this.#exclusive.active || !this.#newTerminalAvailable) return false
    this.#options.onNewTerminal(output)
    return true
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
        view.setNewTerminalAvailable(this.#newTerminalAvailable)
        binding.throwIfAborted()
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
          if (this.#exclusive.active) return
          this.runUserCommands(commands)
          engine.frame.flush()
        },
        afterRun: (action) => engine.afterRun(action),
        allows: (command) => engine.check(command) === null,
        currentFrame: () => engine.frame.get(),
        held: (id) => this.#options.onWindowHeld(id),
        takeActivation: (event, hit) =>
          this.#documents.get(root.ownerDocument)?.pointer.takeActivation(event, hit) ?? false,
        focus: (id, keepLayers) =>
          this.runUserCommands([{ kind: WmCommandKind.Focus, id, keepLayers }]),
        close: (id) => engine.run([{ kind: WmCommandKind.Close, id }]),
        // A window is focused before it fills the output, so it never fills it from behind.
        toggle: (id, state) =>
          this.runUserCommands([
            { kind: WmCommandKind.Focus, id },
            { kind: WmCommandKind.ToggleState, id, state },
          ]),
        newTerminal: () => this.#newTerminal(outputId),
        focusedId: () => engine.focusedId,
        layoutApplied: () => this.#options.onLayoutApplied(),
        shownChanged: (id) => {
          for (const notify of Array.from(this.#shownListeners)) notify(id)
        },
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
    const mount = this.#mounts.get(windowId)
    if (!mount) return false
    const sensors = this.#documents.get(mount.ownerDocument)
    if (!sensors || sensors.signal.aborted || !sensors.pointer.pointerDown) return false
    return sensors.pointer.adopt(windowId, edge)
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
    const exclusive = this.#exclusive
    exclusive.bind(doc, signal)
    new LayerSensor(doc, backgroundLayers(engine, exclusive), this.layerElements, signal, outputId)
    const timers = this.#options.timers ?? windowTimers(doc)
    const windows = this.#pointerWindows(view, signal)
    const { runUserCommands } = this
    const pointer = new PointerSensor(
      doc,
      { engine, windows, clock, timers, exclusive, runUserCommands },
      signal,
    )
    const router = new KeyboardRouter(
      doc,
      {
        engine,
        runUserCommands,
        output: outputId,
        exclusive,
        local: (id) => {
          const mount = this.#mounts.get(id)
          return (
            mount !== undefined && engine.get(id)?.output === outputId && view.mounted(id, mount)
          )
        },
        frontClient: (field) => this.#frontClient(doc, outputId, view, signal, field),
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
        onNewTerminal: () => this.#newTerminal(outputId),
        onToggleOverview: this.#options.onToggleOverview,
        arrangeTarget: () => this.#arrangeTarget(view, signal),
      },
      signal,
    )
    const sensors = { pointer, router, signal }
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

  #frontClient(
    doc: Document,
    outputId: string,
    view: FrameView,
    signal: AbortSignal,
    field: Element,
  ): string | null {
    if (signal.aborted || this.#views.size < 2) return null
    const id = view.activeId
    const frame = this.#options.engine.frame.get()
    if (id === null || frame.outputs.get(outputId)?.activeId !== id) return null
    const win = frame.windows.get(id)
    if (!win || win.output !== outputId || !win.visible) return null
    const mount = this.#mounts.get(id)
    if (!mount || mount.inert || mount.ownerDocument !== doc || !view.mounted(id, mount))
      return null
    if (win.kind !== WindowKind.Wayland) return mount.contains(field) ? id : null
    if (mount.contains(field)) return id
    if (!field.isConnected || field.ownerDocument !== doc) return null
    const client = this.#options.client()
    return client?.ownsImeField(id, field) ? id : null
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
      lift: (hit, press, pointer, stillPressed) => {
        // A window is picked up from where it is now, not from where it was a frame ago.
        output.flush()
        if (!stillPressed() || signal.aborted || view.hit(hit.element) !== hit) return null
        const crossing = this.#crossing(hit.windowId, pointer)
        if (!stillPressed() || signal.aborted || view.hit(hit.element) !== hit) {
          crossing?.end()
          return null
        }
        const held = view.lift(hit.windowId, press, pointer, crossing)
        if (!held) crossing?.end()
        return held
      },
      pressed: () => view.holdStrip(),
      released: (panned) => view.releaseStrip(panned),
    }
  }

  #crossing(windowId: string, pointer: DragPoint): OutputDrag | null {
    if (this.#views.size < 2 || pointer.screenX === undefined) return null
    const { engine, canTransfer, readViewport, onOutputDrop } = this.#options
    const mount = this.mountOf(windowId)
    const win = engine.get(windowId)
    if (!mount || !onOutputDrop || win?.kind !== WindowKind.Terminal) return null
    const registration = this.#registered.get(mount)
    if (!registration) return null
    const pickup = (registration.pickup ??= Symbol())
    // A read can synchronously retire an attachment. Keep the original set for this gesture.
    const attached = Array.from(this.#views, ([id, view]) => ({
      id,
      layer: view.layer,
      binding: this.#documents.get(view.layer.ownerDocument)?.signal,
      rect: bounds(view.layer),
    }))
    const stages = attached.map((stage) => ({ ...stage, sample: readViewport?.(stage.id) }))
    const registered = () =>
      mount.isConnected &&
      this.#registered.get(mount) === registration &&
      registration.pickup === pickup &&
      stages.length === this.#views.size &&
      stages.every((stage) => this.#views.get(stage.id)?.layer === stage.layer)
    const source = stages.find((stage) => stage.id === win.output)
    if (!source) return null
    return new OutputDrag(
      {
        source,
        windowId,
        mount,
        engine,
        stages,
        registered,
        readViewport,
        onOutputDrop,
        canTransfer,
      },
      pointer,
    )
  }

  /** The card with keyboard focus in an open phone overview, or else the focused window. */
  #arrangeTarget(view: FrameView, signal: AbortSignal): string | null {
    // The overview may have closed since the last frame, or the card's window with it.
    this.#options.engine.frame.flush()
    if (signal.aborted || this.#exclusive.active) return null
    return view.focusedCard ?? this.#options.engine.focusedId
  }
}
