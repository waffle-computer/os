import {
  DEFAULT_CONSTRAINTS,
  DEFAULT_VIEWPORT,
  DEFAULT_WINDOW_STATE,
  LayoutMode,
  NO_CONFIGURE,
  ResizeEdge,
  WindowKind,
  WindowStateFlag,
  WindowStateKey,
  type ConfigureSerial,
  type LayoutModeValue,
  type ResizeEdgeValue,
  type ViewportMetrics,
  type WindowRect,
  type WindowStateFlagValue,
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
  type UpdateWindowCommand,
  type WmCommand,
} from './commands'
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
  FormFactor,
  formFactorOf,
  LayoutConst,
  sameConstraints,
  sameSize,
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
import { contentSize, requestedFill } from './layout-fill'
import { drawnFloatingRect, renderedFloatingRect, solveFloating } from './layout-floating'
import { kioskCycle, solveKiosk } from './layout-kiosk'
import { DEFAULT_SCROLL_FRACTION, solveScrolling } from './layout-scrolling'
import { solveSingle } from './layout-single'
import { solveTiling } from './layout-tiling'
import {
  InteractionKind,
  MAIN_OUTPUT,
  ShellMode,
  WindowFill,
  type Interaction,
  type InteractionKindValue,
  type OutputPolicyInput,
  type Placement,
  type PolicyResult,
  type ResizeAnchor,
  type ShellModeValue,
  type WmWindow,
} from './model'
import { moveBefore } from './order'
import { BatchedOutput, type FrameClock, type OutputStore } from './output'
import {
  createOutputState,
  joinOutput,
  leaveOutput,
  OutputRestore,
  type OutputState,
} from './outputs'
import { parseSnapshot, WM_SNAPSHOT_VERSION, type WmStateSnapshot } from './snapshot'

/** What a window's client is asked to be. It travels whole, so no step on the way can lose a part. */
export interface WindowConfigure {
  readonly id: string
  readonly size: Size
  readonly states: readonly WindowStateFlagValue[]
  /** A reply to a client state request: sent even when it repeats the last configure. */
  readonly force: boolean
  /** Grows with every configure; the client's commits report back which one they answer. */
  readonly serial: ConfigureSerial
}

/** Protocol effects of one solve, applied synchronously in this order. */
export interface WmEffectsPort {
  configure(configure: WindowConfigure): void
  /** Logical focus moved. */
  focusChanged(focusedId: string | null): void
  /** The focused window was focused again; DOM focus may have left it. */
  focusRefreshed(focusedId: string): void
  closeRequested(id: string): void
  /** A layer was dismissed by the user or with its parent; its owner settles it now. */
  layerDismissed(layer: LayerEntry, reason: DismissReasonValue): void
  /** A window was moved or sized by a command, or why it was not. */
  arranged(report: ArrangeReport): void
}

export interface EngineInit {
  readonly clock: FrameClock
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

/** What the client has to go by: the last configure, or the size it chose itself since. */
interface LastConfigure {
  readonly width: number
  readonly height: number
  readonly statesKey: string
  readonly serial: ConfigureSerial
}

interface PassEffects {
  refreshId: string | null
  refreshAfterLayer: boolean
  readonly closes: string[]
  readonly dismissed: { readonly layer: LayerEntry; readonly reason: DismissReasonValue }[]
  readonly reports: ArrangeReport[]
}

/** States that fill the work area and that a client request is always answered for. */
const REPLY_STATES: readonly WindowStateKeyValue[] = [
  WindowStateKey.Maximized,
  WindowStateKey.Fullscreen,
]

/** Maximized and fullscreen windows fill the work area; a resize needs an edge to follow. */
function canInteract(win: WmWindow, kind: InteractionKindValue, edge: ResizeEdgeValue): boolean {
  if (win.requested.maximized || win.requested.fullscreen) return false
  return kind !== InteractionKind.Resize || edge !== ResizeEdge.None
}

function sameViewport(a: ViewportMetrics, b: ViewportMetrics): boolean {
  return (
    a.width === b.width &&
    a.height === b.height &&
    a.safeTop === b.safeTop &&
    a.safeRight === b.safeRight &&
    a.safeBottom === b.safeBottom &&
    a.safeLeft === b.safeLeft &&
    a.keyboardInsetBottom === b.keyboardInsetBottom &&
    a.scale === b.scale &&
    a.coarsePointer === b.coarsePointer
  )
}

function statesFor(
  win: WmWindow,
  base: readonly WindowStateFlagValue[],
  focused: boolean,
  resizing: boolean,
): WindowStateFlagValue[] {
  const states = base.slice()
  if (focused) states.push(WindowStateFlag.Activated)
  if (win.requested.maximized && !states.includes(WindowStateFlag.Maximized)) {
    states.push(WindowStateFlag.Maximized)
  }
  if (win.requested.fullscreen && !states.includes(WindowStateFlag.Fullscreen)) {
    states.push(WindowStateFlag.Fullscreen)
  }
  if (resizing) states.push(WindowStateFlag.Resizing)
  return states
}

/**
 * The single owner of window-manager state. `run()` applies commands, then solves once:
 * focus, per-output layout, configure diffing, one immutable frame, then ordered port effects.
 * A run that changes nothing emits nothing and keeps the same frame object.
 */
export class WmEngine {
  readonly #port: WmEffectsPort
  readonly #output: BatchedOutput<WmFrame>
  readonly #windows = new Map<string, WmWindow>()
  readonly #outputs = new Map<string, OutputState>()
  readonly #layers = new LayerStack()
  readonly #lastConfigure = new Map<string, LastConfigure>()
  #configureSerial = NO_CONFIGURE
  readonly #restore = new OutputRestore()
  /** The output whose window was focused last, which keyboard focus stays on while it has one. */
  #activeId = MAIN_OUTPUT
  #focusedId: string | null = null
  #shell: ShellModeValue
  /** Kiosk policy (Console mode): `/dev/console` is in front instead of a client. */
  #consoleActive = true
  #interaction: Interaction | null = null
  #anchor: ResizeAnchor | null = null
  #revision = 0
  #persistKey = ''
  #persistEpoch = 0
  #phase: RunPhaseValue = RunPhase.Idle
  #queued: readonly WmCommand[] = []

  constructor(port: WmEffectsPort, init: EngineInit) {
    this.#port = port
    this.#shell = init.shell ?? ShellMode.Desktop
    this.#outputs.set(
      MAIN_OUTPUT,
      createOutputState(MAIN_OUTPUT, init.viewport ?? DEFAULT_VIEWPORT, init.layout),
    )
    const empty: WmFrame = {
      shell: this.#shell,
      focusedId: null,
      consoleFocused: this.#shell === ShellMode.Console,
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
    return this.#shell
  }

  get layers(): readonly LayerEntry[] {
    return this.#layers.entries
  }

  get windowCount(): number {
    return this.#windows.size
  }

  /** Window ids in window order, output by output. */
  get windowIds(): readonly string[] {
    return Array.from(this.#outputs.values()).flatMap((output) => output.order)
  }

  /** A move or resize is in progress. */
  get interacting(): boolean {
    return this.#interaction !== null
  }

  get(id: string): Readonly<WmWindow> | undefined {
    return this.#windows.get(id)
  }

  layoutOf(output: string): LayoutModeValue | undefined {
    return this.#outputs.get(output)?.layout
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
      const followUp = this.#queued
      this.#queued = []
      if (followUp.length > 0) this.#pass(followUp, RunPhase.FollowUpEffects)
    } finally {
      this.#phase = RunPhase.Idle
      this.#queued = []
    }
  }

  serialize(): WmStateSnapshot {
    const keyOf = (id: string) => this.#windows.get(id)?.restoreKey ?? null
    const windows = this.#windowsOf(this.windowIds).filter((win) => win.restoreKey !== null)
    return {
      version: WM_SNAPSHOT_VERSION,
      shell: this.#shell,
      outputs: Array.from(this.#outputs.values(), (output) => ({
        id: output.id,
        layout: output.layout,
        tiling: output.tiling.toJSON(keyOf),
      })),
      windows: windows.map((win) => {
        const output = this.#outputs.get(win.output)!
        return {
          restoreKey: win.restoreKey!,
          output: win.output,
          kind: win.kind,
          rect: output.floating.getRect(win.id) ?? null,
          requested: win.requested,
          scrollFraction: output.scroll.get(win.id) ?? null,
        }
      }),
      focusOrder: this.#recentIds.map(keyOf).filter((key) => key !== null),
      consoleOpen: this.#consoleOpen,
    }
  }

  #pass(commands: readonly WmCommand[], effectsPhase: RunPhaseValue): void {
    this.#phase = RunPhase.Applying
    const fx: PassEffects = {
      refreshId: null,
      refreshAfterLayer: false,
      closes: [],
      dismissed: [],
      reports: [],
    }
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
    if (focus !== prevFocus) {
      this.#port.focusChanged(focus)
    } else if (focus !== null && (fx.refreshId === focus || fx.refreshAfterLayer)) {
      this.#port.focusRefreshed(focus)
    }
    for (const id of fx.closes) this.#port.closeRequested(id)
    for (const { layer, reason } of fx.dismissed) {
      if (reason !== DismissReason.Owner) this.#port.layerDismissed(layer, reason)
    }
    for (const report of fx.reports) this.#port.arranged(report)
  }

  /** The output that keyboard focus is on: the last one used, or another once that has no window. */
  get #active(): OutputState {
    const last = this.#outputs.get(this.#activeId)
    if (last && last.recent.length > 0) return last
    const outputs = Array.from(this.#outputs.values())
    return outputs.find((output) => output.recent.length > 0) ?? outputs[0]!
  }

  /** The window in front on the output that has keyboard focus. */
  get #frontId(): string | null {
    return this.#active.recent[0] ?? null
  }

  /** Every window, the ones of the output with keyboard focus first, then most recently used. */
  get #recentIds(): readonly string[] {
    const active = this.#active
    const others = Array.from(this.#outputs.values()).filter((output) => output !== active)
    return active.recent.concat(others.flatMap((output) => output.recent))
  }

  #windowsOf(ids: readonly string[]): WmWindow[] {
    return ids.map((id) => this.#windows.get(id)!)
  }

  /** `/dev/console` is in front in Console mode: no client has focus or is presented. */
  get #kioskConsole(): boolean {
    return this.#shell === ShellMode.Console && (this.#consoleActive || this.#windows.size === 0)
  }

  #computeFrame(prev: WmFrame): { frame: WmFrame; configures: WindowConfigure[] } {
    const kioskConsole = this.#kioskConsole
    const blocked = this.#layers.holdsFocus || kioskConsole
    // Focus that left an output without windows stays away until one there asks for it.
    this.#activeId = this.#active.id
    const nextFocus = blocked ? null : this.#frontId
    this.#focusedId = nextFocus
    const placements = new Map<string, Placement>()
    const outputs = new Map<string, OutputView>()
    for (const output of this.#outputs.values()) {
      const result = this.#solveOutput(output)
      for (const [id, placement] of result.placements) placements.set(id, placement)
      const input = {
        id: output.id,
        layout: output.layout,
        formFactor: formFactorOf(output.viewport),
        windowIds: output.order,
        recentIds: output.recent,
      }
      outputs.set(output.id, buildOutputView(input, result, prev.outputs.get(output.id)))
    }
    const views = new Map<string, WindowView>()
    const configures: WindowConfigure[] = []
    const interactingId = this.#interaction?.windowId ?? null
    for (const win of this.#windowsOf(this.windowIds)) {
      const placement = placements.get(win.id)
      if (!placement) continue
      const prevView = prev.windows.get(win.id)
      views.set(win.id, buildWindowView(win, placement, nextFocus, interactingId, prevView))
      const configure = this.#configureFor(win, placement)
      if (configure) configures.push(configure)
    }
    const frame: WmFrame = {
      shell: this.#shell,
      focusedId: nextFocus,
      consoleFocused: kioskConsole,
      keysVisible: kioskConsole || this.#terminalInFront(),
      windows: views,
      outputs,
      layers: this.#layers.entries,
      persistEpoch: this.#persistEpoch,
    }
    return { frame, configures }
  }

  /** The console panel is open, or the front window is a terminal. */
  #terminalInFront(): boolean {
    if (this.#consoleOpen) return true
    const front = this.#frontId
    return front !== null && this.#windows.get(front)?.kind === WindowKind.Terminal
  }

  get #consoleOpen(): boolean {
    return this.#layers.entries.some((layer) => layer.kind === LayerKind.ConsolePanel)
  }

  #solveOutput(output: OutputState): PolicyResult {
    const frontId = output.recent[0] ?? null
    const input: OutputPolicyInput = {
      viewport: output.viewport,
      layout: output.layout,
      work: computeWorkArea(output.viewport),
      windows: this.#windowsOf(output.order),
      focusedId: this.#focusedId,
      frontId,
      recentIds: output.recent,
      overview: this.#layers.has(OVERVIEW_LAYER.id),
      anchor: this.#anchor,
    }
    if (this.#shell === ShellMode.Console) {
      return solveKiosk(input, this.#kioskConsole ? null : frontId)
    }
    if (this.#single(output)) return solveSingle(input)
    switch (output.layout) {
      case LayoutMode.Floating:
        return solveFloating(input, output.floating)
      case LayoutMode.Scrolling:
        return solveScrolling(input, output.scroll)
      case LayoutMode.Tiling:
        return solveTiling(input, output.tiling)
    }
  }

  #configureFor(win: WmWindow, placement: Placement): WindowConfigure | null {
    if (win.kind !== WindowKind.Wayland) return null
    const focused = win.id === this.#focusedId
    const states = statesFor(win, placement.baseStates, focused, this.#resizing(win.id))
    const width = Math.max(0, Math.round(placement.configure.width))
    const height = Math.max(0, Math.round(placement.configure.height))
    const statesKey = states.toSorted((a, b) => a - b).join(',')
    const prev = this.#lastConfigure.get(win.id)
    const force = win.pendingStateReply
    const same =
      prev !== undefined &&
      prev.width === width &&
      prev.height === height &&
      prev.statesKey === statesKey
    if (same && !force) return null
    if (force) this.#windows.set(win.id, { ...win, pendingStateReply: false })
    const serial = ++this.#configureSerial as ConfigureSerial
    this.#lastConfigure.set(win.id, { width, height, statesKey, serial })
    return { id: win.id, size: { width, height }, states, force, serial }
  }

  #currentPersistKey(): string {
    const parts = Array.from(
      this.#outputs.values(),
      (o) => `${o.id}=${o.floating.revision}.${o.tiling.revision}`,
    )
    return `${this.#revision}|${this.#recentIds.join(',')}|${parts.join('|')}`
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
        const win = this.#windows.get(command.id)
        if (!win) return false
        return this.#setRequested(command.id, command.state, !win.requested[command.state], false)
      }
      case WmCommandKind.RemoveWindow:
        return this.#removeWindow(command.id)
      case WmCommandKind.Focus:
        return this.#focus(command.id, fx)
      case WmCommandKind.FocusAdjacent:
        return this.#focusAdjacent(command.delta, fx)
      case WmCommandKind.Step:
      case WmCommandKind.Place:
      case WmCommandKind.Swap:
      case WmCommandKind.Size:
        return this.#arrange(command, fx)
      case WmCommandKind.Close:
        if (!this.#windows.has(command.id)) return false
        fx.closes.push(command.id)
        return true
      case WmCommandKind.BeginMove:
        return this.#beginInteraction(command.id, InteractionKind.Move, ResizeEdge.None)
      case WmCommandKind.BeginResize:
        return this.#beginInteraction(command.id, InteractionKind.Resize, command.edge)
      case WmCommandKind.PointerDelta:
        return this.#pointerDelta(command.dx, command.dy)
      case WmCommandKind.EndInteraction:
      case WmCommandKind.CancelInteraction:
        return this.#endInteraction()
      case WmCommandKind.SetLayout:
        return this.#setLayout(command.output, command.layout)
      case WmCommandKind.SetViewport:
        return this.#setViewport(command.output, command.viewport, fx)
      case WmCommandKind.SetShell:
        if (command.shell === this.#shell) return false
        this.#shell = command.shell
        this.#interaction = null
        this.#closeStaleOverview(fx)
        this.#revision++
        return true
      case WmCommandKind.OpenLayer:
        return this.#openLayer(command.layer)
      case WmCommandKind.DismissLayer:
        return this.#dismissLayer(command.id, command.reason, fx)
      case WmCommandKind.LayerEscape: {
        const target = this.#layers.escapeTarget()
        return target ? this.#dismissLayer(target.id, DismissReason.Escape, fx) : false
      }
      case WmCommandKind.LayerOutsidePress: {
        const target = this.#layers.outsidePressTarget(new Set(command.insideLayerIds))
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
    if (this.#windows.has(command.id)) return false
    const outputId =
      command.output !== undefined && this.#outputs.has(command.output)
        ? command.output
        : MAIN_OUTPUT
    const output = this.#outputs.get(outputId)!
    const committed = command.committed ?? { width: 0, height: 0 }
    const win: WmWindow = {
      id: command.id,
      kind: command.windowKind,
      output: outputId,
      restoreKey: command.restoreKey ?? null,
      parentId: command.parentId ?? null,
      title: command.title ?? '',
      appId: command.appId ?? '',
      constraints: { ...DEFAULT_CONSTRAINTS, ...command.constraints },
      committed,
      mappedSize: committed,
      requested: { ...DEFAULT_WINDOW_STATE, ...command.requested },
      pendingStateReply: command.stateReply ?? false,
    }
    if (output.tiling.root !== null) {
      output.tiling.insert(win.id, output.recent[0] ?? null, computeWorkArea(output.viewport))
    }
    output.scroll.set(win.id, DEFAULT_SCROLL_FRACTION)
    this.#windows.set(win.id, win)
    const focus = command.focus ?? true
    joinOutput(output, win.id, focus)
    // A client that opens focused presents at once: over the console, or out of the overview.
    if (focus) {
      this.#activeId = outputId
      this.#consoleActive = false
      this.#dismissLayer(OVERVIEW_LAYER.id, DismissReason.Owner, fx)
    }
    this.#revision++
    this.#applyRestore(win.id)
    return true
  }

  #updateWindow(command: UpdateWindowCommand): boolean {
    const win = this.#windows.get(command.id)
    if (!win) return false
    const constraints = { ...win.constraints, ...command.constraints }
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
    this.#windows.set(win.id, next)
    return true
  }

  #commitSize(id: string, { width, height }: Size, answers: ConfigureSerial): boolean {
    const win = this.#windows.get(id)
    if (!win) return false
    const committed = { width, height }
    const resized = !sameSize(win.committed, committed)
    if (resized) this.#windows.set(id, { ...win, committed })
    // Until a commit answers the last configure, its size may be one the window has moved on from.
    const last = this.#lastConfigure.get(id)
    if (!last || answers < last.serial) return resized
    const chosen = this.#followClient(win, committed, last)
    const settled = this.#anchor?.windowId === id && this.#anchor.ended
    if (settled) this.#bakeAnchor()
    return resized || chosen || settled
  }

  /**
   * A window that floats free keeps the size its client answers with, whether that is the one it
   * was asked for or its own. The client already has that size, so it is not configured with it:
   * two quick resizes would otherwise send it back and forth between them.
   */
  #followClient(win: WmWindow, committed: Size, last: LastConfigure): boolean {
    if (requestedFill(win) !== WindowFill.None || this.#resizing(win.id)) return false
    const output = this.#floatingDesktop(win)
    const before = output?.floating.getRect(win.id)
    if (!output || !before) return false
    const frame = {
      width: committed.width,
      height: committed.height + LayoutConst.TitleBarHeightPx,
    }
    output.floating.setSize(win.id, frame, win.constraints)
    const after = output.floating.getRect(win.id)!
    // A size outside the window's limits is still asked to fit them, once.
    if (sameSize(contentSize(after, false), committed)) {
      this.#lastConfigure.set(win.id, { ...last, ...committed })
    }
    return after !== before
  }

  #setRequested(
    id: string,
    state: WindowStateKeyValue,
    value: boolean,
    fromClient: boolean,
  ): boolean {
    const win = this.#windows.get(id)
    if (!win) return false
    const changed = win.requested[state] !== value
    const reply = fromClient && REPLY_STATES.includes(state)
    if (!changed && !reply) return false
    const fillsWorkArea = changed && REPLY_STATES.includes(state)
    if (fillsWorkArea) this.#bakeAnchor()
    // A window that starts filling the work area stops following the pointer.
    if (fillsWorkArea && value && this.#interaction?.windowId === id) this.#interaction = null
    this.#windows.set(id, {
      ...win,
      requested: { ...win.requested, [state]: value },
      pendingStateReply: win.pendingStateReply || reply,
    })
    if (changed) this.#revision++
    return true
  }

  #removeWindow(id: string): boolean {
    const win = this.#windows.get(id)
    if (!win) return false
    this.#windows.delete(id)
    this.#lastConfigure.delete(id)
    leaveOutput(this.#outputs.get(win.output)!, id)
    this.#letGo(id)
    if (this.#windows.size === 0) this.#consoleActive = true
    this.#revision++
    return true
  }

  #focus(id: string, fx: PassEffects): boolean {
    const win = this.#windows.get(id)
    if (!win) return false
    let changed = false
    const presents = this.#shell === ShellMode.Console && this.#consoleActive
    if (presents) this.#consoleActive = false
    if (win.requested.minimized) {
      this.#windows.set(id, { ...win, requested: { ...win.requested, minimized: false } })
      this.#revision++
      changed = true
    }
    if (this.#frontId !== id) {
      const output = this.#outputs.get(win.output)!
      output.recent = [id].concat(output.recent.filter((other) => other !== id))
      this.#activeId = output.id
      return true
    }
    if (presents) return true
    if (this.#focusedId !== id) return changed
    fx.refreshId = id
    return true
  }

  /** Steps through the windows of the output that has keyboard focus. */
  #focusAdjacent(delta: -1 | 1, fx: PassEffects): boolean {
    const ids = this.#active.order
    if (this.#shell === ShellMode.Console) return this.#kioskStep(ids, delta, fx)
    if (ids.length <= 1) return false
    const current = this.#focusedId === null ? -1 : ids.indexOf(this.#focusedId)
    const next = current < 0 ? 0 : (current + delta + ids.length) % ids.length
    return this.#focus(ids[next]!, fx)
  }

  #plan(command: ArrangeCommand): ArrangePlan {
    const win = this.#windows.get(command.id)
    if (!win) return refuse(Refusal.Closed)
    if (this.#shell === ShellMode.Console) return refuse(Refusal.WrongLayout)
    const output = this.#outputs.get(win.output)!
    const group = {
      output,
      work: computeWorkArea(output.viewport),
      single: this.#single(output),
      windows: this.#windowsOf(output.order),
      floating: (each: WmWindow) => {
        const drawn = this.#drawnRect(each, output)
        return { drawn, stored: output.floating.getRect(each.id)! }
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
    this.#letGo(command.id)
    this.#revision++
    fx.reports.push({ command, result: plan.result })
    return true
  }

  /** Window `id` stops following the pointer, and an edge it was resized from. */
  #letGo(id: string): void {
    if (this.#interaction?.windowId === id) this.#interaction = null
    if (this.#anchor?.windowId === id) this.#anchor = null
  }

  /** Console mode steps over `[console, ...windows]` in window order (not MRU). */
  #kioskStep(ids: readonly string[], delta: -1 | 1, fx: PassEffects): boolean {
    if (ids.length === 0) return false
    const current = this.#kioskConsole ? null : this.#focusedId
    const next = kioskCycle(ids, current, delta)
    if (next !== null) return this.#focus(next, fx)
    this.#consoleActive = true
    return true
  }

  /** Desktop mode on a phone draws one app at a time. */
  #single(output: OutputState): boolean {
    return this.#shell === ShellMode.Desktop && formFactorOf(output.viewport) === FormFactor.Mobile
  }

  #floatingDesktop(win: WmWindow): OutputState | null {
    if (this.#shell !== ShellMode.Desktop) return null
    const output = this.#outputs.get(win.output)!
    const floating = output.layout === LayoutMode.Floating && !this.#single(output)
    return floating ? output : null
  }

  #resizing(id: string): boolean {
    return this.#interaction?.kind === InteractionKind.Resize && this.#interaction.windowId === id
  }

  #beginInteraction(id: string, kind: InteractionKindValue, edge: ResizeEdgeValue): boolean {
    const win = this.#windows.get(id)
    const output = win ? this.#floatingDesktop(win) : null
    if (!win || !output || !canInteract(win, kind, edge)) return false
    this.#bakeAnchor()
    const drawn = this.#drawnRect(win, output)
    this.#interaction = { kind, windowId: id, edge, from: drawn, dx: 0, dy: 0 }
    // The pointer takes the window as it is drawn. A move takes only the place, so a client that
    // has yet to answer its floating size still gets it.
    if (kind !== InteractionKind.Resize) {
      output.floating.setPosition(id, drawn.x, drawn.y)
      return true
    }
    output.floating.setRect(id, drawn)
    this.#armAnchor(win, edge, drawn)
    return true
  }

  #drawnRect(win: WmWindow, output: OutputState): WindowRect {
    const work = computeWorkArea(output.viewport)
    return drawnFloatingRect(win, output.floating, this.#anchor, work)
  }

  #armAnchor(win: WmWindow, edge: ResizeEdgeValue, drawn: WindowRect): void {
    if (win.kind !== WindowKind.Wayland) return
    const right = (edge & ResizeEdge.Left) === 0 ? null : drawn.x + drawn.width
    const bottom = (edge & ResizeEdge.Top) === 0 ? null : drawn.y + drawn.height
    if (right === null && bottom === null) return
    this.#anchor = { windowId: win.id, right, bottom, ended: false }
  }

  /** Writes the anchored position back to the stored rect and drops the anchor. */
  #bakeAnchor(): void {
    const anchor = this.#anchor
    if (!anchor) return
    this.#anchor = null
    const win = this.#windows.get(anchor.windowId)
    const output = win ? this.#outputs.get(win.output) : undefined
    const stored = output?.floating.getRect(anchor.windowId)
    if (!win || !output || !stored) return
    const rendered = renderedFloatingRect(win, stored, anchor)
    output.floating.setPosition(win.id, rendered.x, rendered.y)
  }

  #pointerDelta(dx: number, dy: number): boolean {
    const interaction = this.#interaction
    if (!interaction || (dx === 0 && dy === 0)) return false
    const win = this.#windows.get(interaction.windowId)!
    const output = this.#outputs.get(win.output)!
    const work = computeWorkArea(output.viewport)
    if (interaction.kind === InteractionKind.Move) {
      output.floating.move(win.id, dx, dy, this.#drawnRect(win, output), work)
      return true
    }
    // A step may be a fraction of a pixel, or end at a limit of the window. So each one counts from
    // where the resize began, and not from the size that the last one was rounded or held to.
    const resize = { ...interaction, dx: interaction.dx + dx, dy: interaction.dy + dy }
    this.#interaction = resize
    output.floating.resize(win.id, resize, win.constraints, work)
    return true
  }

  #endInteraction(): boolean {
    if (!this.#interaction) return false
    this.#interaction = null
    const anchor = this.#anchor
    if (!anchor) return true
    const win = this.#windows.get(anchor.windowId)
    const stored = win ? this.#outputs.get(win.output)?.floating.getRect(win.id) : undefined
    const rendered = win && stored ? renderedFloatingRect(win, stored, anchor) : undefined
    const caughtUp =
      rendered !== undefined &&
      rendered.width === stored?.width &&
      rendered.height === stored.height
    if (caughtUp) this.#bakeAnchor()
    else this.#anchor = { ...anchor, ended: true }
    return true
  }

  #setLayout(outputId: string, layout: LayoutModeValue): boolean {
    const output = this.#outputs.get(outputId)
    if (!output || output.layout === layout) return false
    this.#bakeAnchor()
    // A move or resize on this output ends; one on another output goes on.
    const dragged = this.#interaction && this.#windows.get(this.#interaction.windowId)
    if (dragged?.output === outputId) this.#interaction = null
    output.layout = layout
    this.#revision++
    return true
  }

  #setViewport(outputId: string, viewport: ViewportMetrics, fx: PassEffects): boolean {
    const output = this.#outputs.get(outputId)
    if (!output || sameViewport(output.viewport, viewport)) return false
    this.#bakeAnchor()
    output.viewport = viewport
    this.#closeStaleOverview(fx)
    return true
  }

  /** The overview exists only while the main output draws one app at a time. */
  #overviewAllowed(): boolean {
    return this.#single(this.#outputs.get(MAIN_OUTPUT)!)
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
    if (this.#outputs.has(id)) return false
    this.#outputs.set(id, createOutputState(id, viewport, LayoutMode.Floating))
    this.#revision++
    return true
  }

  #detachOutput(id: string): boolean {
    if (id === MAIN_OUTPUT || !this.#outputs.has(id)) return false
    const { order, recent } = this.#outputs.get(id)!
    const main = this.#outputs.get(MAIN_OUTPUT)!
    const inFront = this.#active.id === id ? recent.concat(main.recent) : main.recent.concat(recent)
    for (const win of this.#windowsOf(order)) this.#relocate(win, main)
    main.recent = inFront
    this.#outputs.delete(id)
    this.#revision++
    return true
  }

  #moveToOutput(windowId: string, outputId: string): boolean {
    const win = this.#windows.get(windowId)
    const output = this.#outputs.get(outputId)
    if (!win || win.output === outputId || !output) return false
    this.#relocate(win, output)
    this.#revision++
    return true
  }

  /** Moves a window to another output, keeping its floating size, and keyboard focus if it has that. */
  #relocate(win: WmWindow, to: OutputState): void {
    const from = this.#outputs.get(win.output)!
    const rect = from.floating.getRect(win.id)
    const fraction = from.scroll.get(win.id) ?? DEFAULT_SCROLL_FRACTION
    const inFront = this.#frontId === win.id
    leaveOutput(from, win.id)
    joinOutput(to, win.id, inFront)
    if (inFront) this.#activeId = to.id
    this.#letGo(win.id)
    this.#windows.set(win.id, { ...win, output: to.id })
    to.scroll.set(win.id, fraction)
    if (!rect) return
    const size = { width: rect.width, height: rect.height }
    to.floating.ensureWindow(win.id, computeWorkArea(to.viewport), win.constraints, size)
  }

  #installRestore(input: unknown): boolean {
    const snapshot = parseSnapshot(input)
    if (!snapshot) return false
    this.#shell = snapshot.shell
    for (const entry of snapshot.outputs) {
      const output = this.#outputs.get(entry.id)
      if (output) output.layout = entry.layout
    }
    this.#restore.install(snapshot)
    for (const id of this.windowIds) this.#applyRestore(id)
    this.#revision++
    return true
  }

  #applyRestore(id: string): void {
    const win = this.#windows.get(id)
    const placement = win?.restoreKey ? this.#restore.take(win.restoreKey) : undefined
    if (!win || !placement) return
    const placed = this.#outputs.get(placement.output)
    if (placed && placed.id !== win.output) this.#relocate(win, placed)
    const moved = this.#windows.get(id)!
    this.#windows.set(id, { ...moved, requested: placement.requested })
    const keyOf = (wid: string) => this.#windows.get(wid)?.restoreKey ?? null
    const output = this.#outputs.get(moved.output)!
    const next = this.#restore.follower(placement.restoreKey, output.order, keyOf)
    if (next !== undefined) output.order = moveBefore(output.order, id, next)
    const work = computeWorkArea(output.viewport)
    if (placement.rect) output.floating.placeRestored(id, placement.rect, work, moved.constraints)
    if (placement.scrollFraction !== null) output.scroll.set(id, placement.scrollFraction)
    const keyToId = new Map<string, string>()
    for (const other of this.#windowsOf(output.order)) {
      if (other.restoreKey !== null) keyToId.set(other.restoreKey, other.id)
    }
    this.#restore.applyTiling(output, keyToId, output.order)
    this.#restoreFocus(keyOf)
  }

  /** The window the snapshot had focused last, of those that are back, has keyboard focus. */
  #restoreFocus(keyOf: (id: string) => string | null): void {
    const recent = this.#restore.orderFocus(this.#recentIds, keyOf)
    for (const output of this.#outputs.values()) {
      output.recent = recent.filter((id) => this.#windows.get(id)!.output === output.id)
    }
    const [front] = recent
    if (front !== undefined) this.#activeId = this.#windows.get(front)!.output
  }
}
