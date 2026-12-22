import {
  DEFAULT_VIEWPORT,
  LayoutMode,
  WindowKind,
  WindowStateKey,
  type ConfigureSerial,
  type LayoutModeValue,
  type ViewportMetrics,
  type WindowRect,
  type WindowStateKeyValue,
} from '../contract'
import {
  ArrangeResultKind,
  planArrange,
  Refusal,
  refuse,
  type ArrangePlan,
  type ArrangeReport,
  type RefusalValue,
} from './arrange'
import {
  WmCommandKind,
  type AddWindowCommand,
  type ArrangeCommand,
  type BeginResizeCommand,
  type UpdateWindowCommand,
  type WmCommand,
} from './commands'
import { stageColdWindow, stageMove } from './cold-window'
import { Configures, type WindowConfigure } from './configures'
import {
  buildOutputView,
  buildWindowView,
  shareFrame,
  type OutputView,
  type WindowView,
  type WmFrame,
} from './frame'
import {
  computeWorkArea,
  formFactorOf,
  sameConstraints,
  sameSize,
  sameViewport,
  type Point,
  type Size,
} from './geometry'
import {
  DismissReason,
  LayerKind,
  LayerStack,
  OVERVIEW_LAYER,
  type DismissReasonValue,
  type LayerEntry,
} from './layers'
import { contentSize, frameConstraints, requestedFill } from './layout-fill'
import { kioskCycle } from './layout-kiosk'
import {
  MAIN_OUTPUT,
  ShellMode,
  WindowFill,
  type Placement,
  type ShellModeValue,
  type WmWindow,
} from './model'
import { BatchedOutput, type FrameClock, type OutputStore } from './output'
import { createOutputState, leaveOutput, type OutputState } from './outputs'
import { FloatingResize } from './resize'
import { serializeState, SessionRestore } from './restore'
import { parseSnapshot, type WmStateSnapshot } from './snapshot'
import { solveOutput } from './solve'
import { WmState } from './state'

/** Protocol effects of one solve, applied synchronously in this order. */
export interface WmEffectsPort {
  configure(configure: WindowConfigure): void
  /** Logical focus moved. Only an explicit focus command requests DOM focus outside the shell. */
  focusChanged(focusedId: string | null, explicit: boolean): void
  /** The focused window was focused again; DOM focus may have left it. */
  focusRefreshed(focusedId: string, explicit: boolean): void
  closeRequested(id: string): void
  /** A layer was dismissed by the user or with its parent; its owner settles it now. */
  layerDismissed(layer: LayerEntry, reason: DismissReasonValue): void
  /** A window was moved or sized by a command, or why it was not. */
  arranged(report: ArrangeReport): void
}

export interface EngineInit {
  readonly clock: FrameClock
  /** Height of a decorated title in CSS pixels, including its separator. */
  readonly titleBarHeightPx?: number
  readonly viewport?: ViewportMetrics
  readonly layout?: LayoutModeValue
  readonly shell?: ShellModeValue
}

/** Commands issued by an effect of a follow-up pass: effects may nest only one level. */
export class WmReentryError extends Error {
  constructor() {
    super('WM commands re-entered run() from a follow-up pass')
  }
}

const RunPhase = {
  Idle: 0,
  Applying: 1,
  Effects: 2,
  FollowUpEffects: 3,
} as const

type RunPhaseValue = (typeof RunPhase)[keyof typeof RunPhase]

interface PassEffects {
  /** A window ID, null for a deliberate step to the console, undefined for no request. */
  requestedFocus?: string | null
  refreshAfterLayer: boolean
  readonly closes: string[]
  readonly dismissed: { readonly layer: LayerEntry; readonly reason: DismissReasonValue }[]
  readonly reports: ArrangeReport[]
}

function emptyEffects(): PassEffects {
  return { refreshAfterLayer: false, closes: [], dismissed: [], reports: [] }
}

/** States that fill the work area and that a client request is always answered for. */
const REPLY_STATES: readonly WindowStateKeyValue[] = [
  WindowStateKey.Maximized,
  WindowStateKey.Fullscreen,
]

/**
 * The single owner of window-manager state. `run()` applies commands, then solves once:
 * focus, per-output layout, configure diffing, one immutable frame, then ordered port effects.
 * A run that changes nothing emits nothing and keeps the same frame object.
 */
export class WmEngine {
  readonly #port: WmEffectsPort
  readonly #output: BatchedOutput<WmFrame>
  readonly #state: WmState
  readonly #layers = new LayerStack()
  #configures = new Configures()
  readonly #resize: FloatingResize
  readonly #restore: SessionRestore
  #focusedId: string | null = null
  #revision = 0
  #persistKey = ''
  #persistEpoch = 0
  #phase: RunPhaseValue = RunPhase.Idle
  #queued: readonly WmCommand[] = []
  readonly #cleanup: (() => void)[] = []

  constructor(port: WmEffectsPort, init: EngineInit) {
    this.#port = port
    const state = new WmState(
      init.shell ?? ShellMode.Desktop,
      init.viewport ?? DEFAULT_VIEWPORT,
      init.layout,
      init.titleBarHeightPx,
    )
    this.#state = state
    this.#resize = new FloatingResize(state)
    this.#restore = new SessionRestore(state, (win, to) => this.#relocate(win, to))
    const empty: WmFrame = {
      shell: state.shell,
      focusedId: null,
      consoleFocused: state.kioskConsole,
      keysVisible: false,
      windows: new Map(),
      outputs: new Map(),
      layers: this.#layers.entries,
      persistEpoch: 0,
    }
    const first = this.#computeFrame(empty)
    this.#persistKey = this.#currentPersistKey()
    this.#output = new BatchedOutput(first.frame, init.clock)
  }

  /** The view boundary: one immutable frame per solve, delivered at most once per frame. */
  get frame(): OutputStore<WmFrame> {
    return this.#output
  }

  get focusedId(): string | null {
    return this.#focusedId
  }

  get shell(): ShellModeValue {
    return this.#state.shell
  }

  get layers(): readonly LayerEntry[] {
    return this.#layers.entries
  }

  get windowCount(): number {
    return this.#state.windows.size
  }

  /** Window ids in window order, output by output. */
  get windowIds(): readonly string[] {
    return this.#state.windowIds
  }

  /** A resize is in progress. */
  get interacting(): boolean {
    return this.#resize.windowId !== null
  }

  /** A refused press, or one superseded even on the same window, owns no interaction. */
  ownsResize(press: BeginResizeCommand): boolean {
    return this.#resize.owns(press)
  }

  /** A caller that needs a synchronous decision must not queue a command during effects. */
  get canRunImmediately(): boolean {
    return this.#phase === RunPhase.Idle
  }

  /** Dispose at the first idle boundary, even when a focus effect flushed the frame. */
  afterRun(cleanup: () => void): void {
    if (this.#phase === RunPhase.Idle) return cleanup()
    this.#cleanup.push(cleanup)
  }

  get(id: string): Readonly<WmWindow> | undefined {
    return this.#state.windows.get(id)
  }

  previewFloating(id: string, destination: string, corner: Point): WindowRect | null {
    const win = this.#state.windows.get(id)
    const output = this.#state.outputs.get(destination)
    if (!win || output?.layout !== LayoutMode.Floating || this.#state.single(output)) return null
    const previous = this.#state.outputOf(win).floating.getRect(id)
    return output.floating.preview(win, previous, computeWorkArea(output.viewport), corner)
  }

  layoutOf(output: string): LayoutModeValue | undefined {
    return this.#state.outputs.get(output)?.layout
  }

  /** Why `run` would refuse `command` now, or `null` when it would not. */
  check(command: ArrangeCommand): RefusalValue | null {
    return this.#plan(command).refusal
  }

  run(commands: readonly WmCommand[]): void {
    if (this.#phase === RunPhase.Effects) {
      this.#queued = this.#queued.concat(commands)
      return
    }
    if (this.#phase !== RunPhase.Idle) throw new WmReentryError()
    try {
      this.#pass(commands, RunPhase.Effects)
      this.#followUp()
    } finally {
      this.#finishRun()
    }
  }

  #followUp(): void {
    const followUp = this.#queued
    this.#queued = []
    if (followUp.length > 0) this.#pass(followUp, RunPhase.FollowUpEffects)
  }

  #finishRun(): void {
    this.#phase = RunPhase.Idle
    this.#queued = []
    if (this.#cleanup.length) this.#releaseOwners()
  }

  #releaseOwners(): void {
    // A release can itself run a command. Take only the work owed by the completed run.
    for (const release of this.#cleanup.splice(0)) release()
  }

  serialize(): WmStateSnapshot {
    return serializeState(this.#state, this.#consoleOpen)
  }

  /** One private, synchronous admission. The live solver and configure history stay untouched. */
  prepareCold(command: AddWindowCommand) {
    if (!this.#idleForPlacement()) return null
    return this.#prepare(stageColdWindow(this.#state, command))
  }

  prepareMove(id: string, output: string) {
    if (!this.#idleForPlacement()) return null
    const before = this.frame.get()
    return this.#prepare(stageMove(this.#state, before, id, output), id)
  }

  #idleForPlacement(): boolean {
    return (
      this.canRunImmediately &&
      !this.#output.pending &&
      !this.#restore.pending &&
      !this.layers.length &&
      !this.interacting &&
      !this.#resize.anchor
    )
  }

  #unchangedOthers(before: WmFrame, frame: WmFrame, moving: string): boolean {
    for (const [id, view] of before.windows) {
      if (id !== moving && frame.windows.get(id) !== view) return false
    }
    return true
  }

  #prepare(state: WmState | null, moving?: string) {
    const before = this.frame.get()
    if (!state) return null
    const history = this.#configures.fork()
    const solved = this.#computeFrame(before, state, history)
    const frame = { ...solved.frame, persistEpoch: before.persistEpoch + 1 }
    if (moving !== undefined) {
      if (solved.configures.length || frame.focusedId !== before.focusedId) return null
      if (!this.#unchangedOthers(before, frame, moving)) return null
    }
    const current = () => this.#idleForPlacement() && this.frame.get() === before
    return {
      frame,
      current,
      commit: () => {
        if (!current()) throw new Error('Window placement expired')
        this.#state.adoptFloating(state)
        this.#revision++
        this.#bumpPersistEpoch()
        this.#focusedId = frame.focusedId
        this.#configures = history
        this.#output.set(frame)
        this.#phase = RunPhase.Effects
        try {
          this.#emit(solved.configures, before.focusedId, emptyEffects())
          this.#followUp()
        } finally {
          this.#finishRun()
        }
        this.frame.flush()
      },
    }
  }

  #pass(commands: readonly WmCommand[], effectsPhase: RunPhaseValue): void {
    this.#phase = RunPhase.Applying
    const fx = emptyEffects()
    let dirty = false
    for (const command of commands) {
      if (this.#apply(command, fx)) dirty = true
    }
    const prevFocus = this.#focusedId
    const configures = dirty ? this.#solve() : []
    this.#phase = effectsPhase
    this.#emit(configures, prevFocus, fx)
  }

  /** Lays every output out and stores the frame; returns the configures it asks for. */
  #solve(): readonly WindowConfigure[] {
    const solved = this.#computeFrame(this.#output.get())
    this.#focusedId = solved.frame.focusedId
    this.#bumpPersistEpoch()
    const frame = shareFrame(this.#output.get(), {
      ...solved.frame,
      persistEpoch: this.#persistEpoch,
    })
    this.#output.set(frame)
    return solved.configures
  }

  #emit(configures: readonly WindowConfigure[], prevFocus: string | null, fx: PassEffects): void {
    for (const configure of configures) this.#port.configure(configure)
    const focus = this.#focusedId
    const explicit =
      fx.requestedFocus === focus &&
      (focus !== null || (this.#state.kioskConsole && !this.#layers.holdsFocus))
    if (focus !== prevFocus) {
      this.#port.focusChanged(focus, explicit)
    } else if (focus !== null && (explicit || fx.refreshAfterLayer)) {
      this.#port.focusRefreshed(focus, explicit)
    }
    for (const id of fx.closes) this.#port.closeRequested(id)
    for (const { layer, reason } of fx.dismissed) {
      if (reason !== DismissReason.Owner) this.#port.layerDismissed(layer, reason)
    }
    for (const report of fx.reports) this.#port.arranged(report)
  }

  #computeFrame(
    prev: WmFrame,
    state = this.#state,
    history = this.#configures,
  ): { frame: WmFrame; configures: WindowConfigure[] } {
    const { kioskConsole } = state
    const blocked = this.#layers.holdsFocus || kioskConsole
    // Focus that left an output without windows stays away until one there asks for it.
    state.activeId = state.active.id
    const focusedId = blocked ? null : state.frontId
    const context = {
      focusedId,
      overview: this.#layers.has(OVERVIEW_LAYER.id),
      anchor: this.#resize.anchor,
    }
    const placements = new Map<string, Placement>()
    const outputs = new Map<string, OutputView>()
    for (const output of state.outputs.values()) {
      const result = solveOutput(state, output, context)
      for (const [id, placement] of result.placements) placements.set(id, placement)
      const input = {
        id: output.id,
        layout: output.layout,
        formFactor: formFactorOf(output.viewport),
        viewport: output.viewport,
        windowIds: output.order,
        recentIds: output.recent,
      }
      outputs.set(output.id, buildOutputView(input, result, prev.outputs.get(output.id)))
    }
    const { windows, configures } = this.#present(placements, prev, state, focusedId, history)
    const frame: WmFrame = {
      shell: state.shell,
      focusedId,
      consoleFocused: kioskConsole,
      keysVisible: kioskConsole || this.#terminalInFront(state),
      windows,
      outputs,
      layers: this.#layers.entries,
      persistEpoch: this.#persistEpoch,
    }
    return { frame, configures }
  }

  /** The view of every placed window, and the configures its client needs to look like it. */
  #present(
    placements: ReadonlyMap<string, Placement>,
    prev: WmFrame,
    state: WmState,
    focusedId: string | null,
    history: Configures,
  ): { windows: Map<string, WindowView>; configures: WindowConfigure[] } {
    const windows = new Map<string, WindowView>()
    const configures: WindowConfigure[] = []
    const resizingId = this.#resize.windowId
    for (const win of state.windowsOf(state.windowIds)) {
      const placement = placements.get(win.id)
      if (!placement) continue
      const prevView = prev.windows.get(win.id)
      const titleBarHeightPx = placement.borderless ? 0 : state.titleBarHeightPx
      windows.set(
        win.id,
        buildWindowView(win, placement, titleBarHeightPx, focusedId, resizingId, prevView),
      )
      const context = {
        focused: win.id === focusedId,
        resizing: win.id === resizingId,
        titleBarHeightPx,
      }
      const configure = history.next(win, placement, context)
      if (!configure) continue
      configures.push(configure)
      if (configure.force) state.replied(win)
    }
    return { windows, configures }
  }

  /** The console panel is open, or the front window is a terminal. */
  #terminalInFront(state: WmState): boolean {
    if (this.#consoleOpen) return true
    const front = state.frontId
    return front !== null && state.windows.get(front)?.kind === WindowKind.Terminal
  }

  get #consoleOpen(): boolean {
    return this.#layers.entries.some((layer) => layer.kind === LayerKind.ConsolePanel)
  }

  #currentPersistKey(): string {
    const parts = Array.from(
      this.#state.outputs.values(),
      (o) => `${o.id}=${o.floating.revision}.${o.tiling.revision}`,
    )
    return `${this.#revision}|${this.#state.recentIds.join(',')}|${parts.join('|')}`
  }

  #bumpPersistEpoch(): void {
    const key = this.#currentPersistKey()
    if (key === this.#persistKey) return
    this.#persistKey = key
    this.#persistEpoch++
  }

  #apply(command: WmCommand, fx: PassEffects): boolean {
    switch (command.kind) {
      case WmCommandKind.AddWindow:
        return this.#addWindow(command, fx)
      case WmCommandKind.UpdateWindow:
        return this.#updateWindow(command)
      case WmCommandKind.CommitSize:
        return this.#commitSize(command.id, command, command.answers)
      case WmCommandKind.StateRequest:
        return this.#setRequested(command.id, command.state, command.value, true)
      case WmCommandKind.ToggleState: {
        const win = this.#state.windows.get(command.id)
        if (!win) return false
        return this.#setRequested(command.id, command.state, !win.requested[command.state], false)
      }
      case WmCommandKind.RemoveWindow:
        if (fx.requestedFocus === command.id) fx.requestedFocus = undefined
        return this.#removeWindow(command.id)
      case WmCommandKind.Focus:
        return this.#focus(command.id, fx, command.keepLayers)
      case WmCommandKind.FocusAdjacent:
        return this.#focusAdjacent(command.delta, fx)
      case WmCommandKind.Step:
      case WmCommandKind.Place:
      case WmCommandKind.Swap:
      case WmCommandKind.Size:
        return this.#arrange(command, fx)
      case WmCommandKind.Close:
        if (!this.#state.windows.has(command.id)) return false
        fx.closes.push(command.id)
        return true
      case WmCommandKind.BeginResize:
        return this.#resize.begin(command)
      case WmCommandKind.PointerDelta:
        return this.#resize.move(command.dx, command.dy)
      case WmCommandKind.EndInteraction:
      case WmCommandKind.CancelInteraction:
        return this.#resize.end()
      case WmCommandKind.SetLayout:
        return this.#setLayout(command.output, command.layout)
      case WmCommandKind.SetViewport:
        return this.#setViewport(command.output, command.viewport, fx)
      case WmCommandKind.SetShell:
        if (command.shell === this.#state.shell) return false
        this.#state.shell = command.shell
        this.#resize.drop()
        this.#closeStaleOverview(fx)
        this.#revision++
        return true
      case WmCommandKind.SetConsoleAvailable:
        if (command.available === this.#state.consoleAvailable) return false
        this.#state.consoleAvailable = command.available
        this.#state.consoleActive = command.available && this.windowCount === 0
        return this.#state.shell === ShellMode.Console
      case WmCommandKind.OpenLayer:
        return this.#openLayer(command.layer)
      case WmCommandKind.DismissLayer:
        return this.#dismissLayer(command.id, command.reason, fx)
      case WmCommandKind.LayerEscape: {
        const target = this.#layers.escapeTarget()
        return target ? this.#dismissLayer(target.id, DismissReason.Escape, fx) : false
      }
      case WmCommandKind.LayerOutsidePress: {
        const scope = command.scopeLayerIds ? new Set(command.scopeLayerIds) : undefined
        const target = this.#layers.outsidePressTarget(new Set(command.insideLayerIds), scope)
        return target ? this.#dismissLayer(target.id, DismissReason.OutsidePress, fx) : false
      }
      case WmCommandKind.AttachOutput:
        return this.#attachOutput(command.id, command.viewport)
      case WmCommandKind.DetachOutput:
        return this.#detachOutput(command.id)
      case WmCommandKind.MoveToOutput:
        return this.#moveToOutput(command.windowId, command.output)
      case WmCommandKind.Restore:
        return this.#installRestore(command.snapshot)
      case WmCommandKind.DiscardPendingRestore:
        this.#restore.discard()
        return false
    }
  }

  #addWindow(command: AddWindowCommand, fx: PassEffects): boolean {
    if (!this.#state.add(command)) return false
    // A client that opens focused presents at once: over the console, or out of the overview.
    if (command.focus ?? true) {
      if (fx.requestedFocus === null) fx.requestedFocus = undefined
      this.#dismissLayer(OVERVIEW_LAYER.id, DismissReason.Owner, fx)
    }
    this.#revision++
    this.#restore.apply(command.id)
    return true
  }

  #updateWindow(command: UpdateWindowCommand): boolean {
    const { windows } = this.#state
    const win = windows.get(command.id)
    if (!win) return false
    const constraints = command.contentConstraints
      ? frameConstraints(command.contentConstraints, this.#state.titleBarHeightPx, win.constraints)
      : win.constraints
    const next: WmWindow = {
      ...win,
      parentId: command.parentId === undefined ? win.parentId : command.parentId,
      title: command.title ?? win.title,
      appId: command.appId ?? win.appId,
      constraints: sameConstraints(constraints, win.constraints) ? win.constraints : constraints,
    }
    const same =
      next.parentId === win.parentId &&
      next.title === win.title &&
      next.appId === win.appId &&
      next.constraints === win.constraints
    if (same) return false
    windows.set(win.id, next)
    return true
  }

  #commitSize(id: string, { width, height }: Size, answers: ConfigureSerial): boolean {
    const { windows } = this.#state
    const win = windows.get(id)
    if (!win) return false
    const committed = { width, height }
    const resized = !sameSize(win.committed, committed)
    if (resized) windows.set(id, { ...win, committed })
    // Until a commit answers the last configure, its size may be one the window has moved on from.
    if (!this.#configures.answered(id, answers)) return resized
    const chosen = this.#followClient(win, committed)
    const settled = this.#resize.answered(id)
    return resized || chosen || settled
  }

  /** Echoing a client's own size can send it back and forth between two quick resizes. */
  #followClient(win: WmWindow, committed: Size): boolean {
    if (requestedFill(win) !== WindowFill.None) return false
    const output = this.#state.floatingDesktop(win)
    const before = output?.floating.getRect(win.id)
    if (!output || !before) return false
    const frame = this.#resize.clientFrameSize(win.id, before, committed)
    if (!frame) return false
    output.floating.setSize(win.id, frame, win.constraints)
    const after = output.floating.getRect(win.id)!
    // A size outside the window's limits is still asked to fit them, once.
    if (sameSize(contentSize(after, this.#state.titleBarHeightPx), committed))
      this.#configures.chose(win.id, committed)
    return after !== before
  }

  #setRequested(
    id: string,
    state: WindowStateKeyValue,
    value: boolean,
    fromClient: boolean,
  ): boolean {
    const { windows } = this.#state
    const win = windows.get(id)
    if (!win) return false
    const changed = win.requested[state] !== value
    const reply = fromClient && REPLY_STATES.includes(state)
    if (!changed && !reply) return false
    const fillsWorkArea = changed && REPLY_STATES.includes(state)
    if (fillsWorkArea) this.#resize.bake()
    // A window that starts filling the work area stops following the pointer.
    if (fillsWorkArea && value) this.#resize.drop(id)
    windows.set(id, {
      ...win,
      requested: { ...win.requested, [state]: value },
      pendingStateReply: win.pendingStateReply || reply,
    })
    if (changed) this.#revision++
    return true
  }

  #removeWindow(id: string): boolean {
    const state = this.#state
    const win = state.windows.get(id)
    if (!win) return false
    state.windows.delete(id)
    this.#configures.forget(id)
    leaveOutput(state.outputOf(win), id)
    this.#resize.letGo(id)
    if (state.windows.size === 0) state.consoleActive = state.consoleAvailable
    this.#revision++
    return true
  }

  #focus(id: string, fx: PassEffects, keepLayers = false): boolean {
    const state = this.#state
    const win = state.windows.get(id)
    if (!win) return false
    fx.requestedFocus = id
    let changed = !keepLayers && this.#uncoverWindows(fx)
    const presents = state.shell === ShellMode.Console && state.consoleActive
    if (presents) state.consoleActive = false
    if (win.requested.minimized) {
      state.windows.set(id, { ...win, requested: { ...win.requested, minimized: false } })
      this.#revision++
      changed = true
    }
    if (state.frontId !== id) {
      state.raise(win)
      return true
    }
    if (presents) return true
    if (this.#focusedId !== id) return changed
    return true
  }

  /**
   * A picked window gets the keyboard, whichever output it is on. So whatever a press outside
   * closes and keeps the keyboard from windows goes, such as the launcher and the console panel.
   */
  #uncoverWindows(fx: PassEffects): boolean {
    let changed = false
    for (const { id, holdsFocus, dismissOnOutside } of this.#layers.entries.toReversed()) {
      if (!holdsFocus || !dismissOnOutside) continue
      if (this.#dismissLayer(id, DismissReason.OutsidePress, fx)) changed = true
    }
    return changed
  }

  /** Steps through the windows of the output that has keyboard focus. */
  #focusAdjacent(delta: -1 | 1, fx: PassEffects): boolean {
    const state = this.#state
    const ids = state.active.order
    if (state.shell === ShellMode.Console && state.consoleAvailable)
      return this.#kioskStep(ids, delta, fx)
    if (ids.length <= 1) return false
    const current = this.#focusedId === null ? -1 : ids.indexOf(this.#focusedId)
    const next = current < 0 ? 0 : (current + delta + ids.length) % ids.length
    return this.#focus(ids[next]!, fx)
  }

  #plan(command: ArrangeCommand): ArrangePlan {
    const state = this.#state
    const win = state.windows.get(command.id)
    if (!win) return refuse(Refusal.Closed)
    if (state.shell === ShellMode.Console) return refuse(Refusal.WrongLayout)
    const output = state.outputOf(win)
    const group = {
      output,
      work: computeWorkArea(output.viewport),
      single: state.single(output),
      windows: state.windowsOf(output.order),
      floating: (each: WmWindow) => {
        const drawn = this.#resize.drawnRect(each, output)
        return {
          drawn,
          stored: output.floating.getRect(each.id)!,
          titleBarHeightPx: state.titleBarHeightPx,
        }
      },
    }
    return planArrange(group, win, command)
  }

  #arrange(command: ArrangeCommand, fx: PassEffects): boolean {
    const plan = this.#plan(command)
    if (plan.refusal !== null) {
      const result = { kind: ArrangeResultKind.Refused, reason: plan.refusal }
      fx.reports.push({ command, result })
      return false
    }
    plan.apply()
    // It is where the command put it: no pointer or late answer to a resize moves it from there.
    this.#resize.letGo(command.id)
    this.#revision++
    fx.reports.push({ command, result: plan.result })
    return true
  }

  /** Console mode steps over `[console, ...windows]` in window order (not MRU). */
  #kioskStep(ids: readonly string[], delta: -1 | 1, fx: PassEffects): boolean {
    if (ids.length === 0) return false
    const current = this.#state.kioskConsole ? null : this.#focusedId
    const next = kioskCycle(ids, current, delta)
    if (next !== null) return this.#focus(next, fx)
    fx.requestedFocus = null
    this.#state.consoleActive = true
    return true
  }

  #setLayout(outputId: string, layout: LayoutModeValue): boolean {
    const output = this.#state.outputs.get(outputId)
    if (!output || output.layout === layout) return false
    this.#resize.bake()
    // A resize on this output ends; one on another output goes on.
    for (const id of output.order) this.#resize.drop(id)
    output.layout = layout
    this.#revision++
    return true
  }

  #setViewport(outputId: string, viewport: ViewportMetrics, fx: PassEffects): boolean {
    const output = this.#state.outputs.get(outputId)
    if (!output || sameViewport(output.viewport, viewport)) return false
    this.#resize.bake()
    output.viewport = viewport
    this.#closeStaleOverview(fx)
    return true
  }

  /** The overview exists only while the main output draws one app at a time. */
  #overviewAllowed(): boolean {
    return this.#state.single(this.#state.main)
  }

  #closeStaleOverview(fx: PassEffects): void {
    if (this.#overviewAllowed()) return
    this.#dismissLayer(OVERVIEW_LAYER.id, DismissReason.Owner, fx)
  }

  #openLayer(layer: LayerEntry): boolean {
    if (layer.kind === LayerKind.Overview && !this.#overviewAllowed()) return false
    if (!this.#layers.open(layer)) return false
    if (layer.kind === LayerKind.ConsolePanel) this.#revision++
    return true
  }

  #dismissLayer(id: string, reason: DismissReasonValue, fx: PassEffects): boolean {
    const removed = this.#layers.remove(id, reason)
    if (removed.length === 0) return false
    for (const entry of removed) {
      fx.dismissed.push(entry)
      if (!entry.layer.holdsFocus) fx.refreshAfterLayer = true
      if (entry.layer.kind === LayerKind.ConsolePanel) this.#revision++
    }
    return true
  }

  #attachOutput(id: string, viewport: ViewportMetrics): boolean {
    const { outputs } = this.#state
    if (outputs.has(id)) return false
    outputs.set(
      id,
      createOutputState(id, viewport, this.#state.titleBarHeightPx, LayoutMode.Floating),
    )
    this.#revision++
    return true
  }

  #detachOutput(id: string): boolean {
    const state = this.#state
    const leaving = state.outputs.get(id)
    if (id === MAIN_OUTPUT || !leaving) return false
    const { order, recent } = leaving
    const { main } = state
    const inFront = state.active.id === id ? recent.concat(main.recent) : main.recent.concat(recent)
    for (const win of state.windowsOf(order)) this.#relocate(win, main)
    main.recent = inFront
    state.outputs.delete(id)
    this.#revision++
    return true
  }

  #moveToOutput(windowId: string, outputId: string): boolean {
    const win = this.#state.windows.get(windowId)
    const output = this.#state.outputs.get(outputId)
    if (!win || win.output === outputId || !output) return false
    this.#relocate(win, output)
    this.#revision++
    return true
  }

  #relocate(win: WmWindow, to: OutputState): void {
    this.#resize.letGo(win.id)
    this.#state.relocate(win, to)
  }

  #installRestore(input: unknown): boolean {
    const snapshot = parseSnapshot(input)
    if (!snapshot) return false
    this.#restore.install(snapshot)
    this.#revision++
    return true
  }
}
