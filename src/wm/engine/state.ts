import type { AddWindowCommand } from './commands'
import { frameConstraints } from './layout-fill'
import {
  DEFAULT_WINDOW_STATE,
  LayoutMode,
  type LayoutModeValue,
  type ViewportMetrics,
} from '../contract'
import {
  computeWorkArea,
  FormFactor,
  formFactorOf,
  LayoutConst,
  validateTitleBarHeight,
} from './geometry'
import { DEFAULT_SCROLL_FRACTION } from './layout-scrolling'
import { MAIN_OUTPUT, ShellMode, type ShellModeValue, type WmWindow } from './model'
import { OutputState, type WorkspaceState } from './outputs'

/**
 * What the window manager is about: every window, the outputs they are on, and which of those has
 * keyboard focus. Only the engine changes it, through commands.
 */
export class WmState {
  shell: ShellModeValue
  windows = new Map<string, WmWindow>()
  outputs = new Map<string, OutputState>()
  /** The output whose window was focused last, which keyboard focus stays on while it has one. */
  activeId = MAIN_OUTPUT
  /** Whether the console can participate in the kiosk focus cycle. */
  consoleAvailable = true
  /** Kiosk policy (Console mode): `/dev/console` is in front instead of a client. */
  consoleActive = true

  readonly titleBarHeightPx: number

  constructor(
    shell: ShellModeValue,
    viewport: ViewportMetrics,
    layout?: LayoutModeValue,
    titleBarHeightPx: number = LayoutConst.TitleBarHeightPx,
  ) {
    validateTitleBarHeight(titleBarHeightPx)
    this.titleBarHeightPx = titleBarHeightPx
    this.shell = shell
    this.outputs.set(MAIN_OUTPUT, new OutputState(MAIN_OUTPUT, viewport, titleBarHeightPx, layout))
  }

  /** Every solve can raise and clamp windows, including on the other floating outputs. */
  forkFloating(): WmState | null {
    if (this.shell !== ShellMode.Desktop) return null
    const staged = new WmState(
      this.shell,
      this.main.viewport,
      this.main.layout,
      this.titleBarHeightPx,
    )
    for (const [id, output] of this.outputs) {
      if (output.layout !== LayoutMode.Floating || output.tiling.root || this.single(output))
        return null
      staged.outputs.set(id, output.forkFloating())
    }
    staged.windows = new Map(this.windows)
    staged.activeId = this.activeId
    staged.consoleAvailable = this.consoleAvailable
    staged.consoleActive = this.consoleActive
    return staged
  }

  adoptFloating(next: WmState): void {
    this.windows = next.windows
    this.outputs = next.outputs
    this.activeId = next.activeId
    this.consoleActive &&= next.consoleActive
  }

  add(command: AddWindowCommand): boolean {
    if (this.windows.has(command.id)) return false
    const output = this.outputs.get(command.output ?? MAIN_OUTPUT) ?? this.main
    const committed = command.committed ?? { width: 0, height: 0 }
    const win: WmWindow = {
      id: command.id,
      kind: command.windowKind,
      output: output.id,
      workspaceId: output.selected.id,
      restoreKey: command.restoreKey ?? null,
      parentId: command.parentId ?? null,
      title: command.title ?? '',
      appId: command.appId ?? '',
      constraints: frameConstraints(command.contentConstraints ?? {}, this.titleBarHeightPx),
      committed,
      mappedSize: committed,
      requested: { ...DEFAULT_WINDOW_STATE, ...command.requested },
      pendingStateReply: command.stateReply ?? false,
    }
    if (!win.requested.minimized && output.tiling.root !== null) {
      output.tiling.insert(win.id, output.recent[0] ?? null, computeWorkArea(output.viewport))
    }
    output.scroll.set(win.id, DEFAULT_SCROLL_FRACTION)
    this.windows.set(win.id, win)
    const focus = !win.requested.minimized && (command.focus ?? true)
    output.selected.join(win.id, win.requested.minimized, focus)
    if (focus) {
      this.activeId = output.id
      this.consoleActive = false
    }
    return true
  }

  replied(win: WmWindow): void {
    this.windows.set(win.id, { ...win, pendingStateReply: false })
  }

  get main(): OutputState {
    return this.outputs.get(MAIN_OUTPUT)!
  }

  /** The output that keyboard focus is on: the last one used, or another once that has no window. */
  get active(): OutputState {
    const last = this.outputs.get(this.activeId)
    if (last && (this.outputs.size === 1 || last.recent.length > 0)) return last
    const outputs = Array.from(this.outputs.values())
    return outputs.find((output) => output.recent.length > 0) ?? outputs[0]!
  }

  /** The window in front on the output that has keyboard focus. */
  get frontId(): string | null {
    return this.active.recent[0] ?? null
  }

  /** Window ids in window order, output by output. */
  get windowIds(): readonly string[] {
    if (this.outputs.size === 1) return this.main.liveWindowIds
    return Array.from(this.outputs.values()).flatMap((output) => output.liveWindowIds)
  }

  /** Restore focus on selected workspaces first, then the front of each inactive one. */
  get recentIds(): readonly string[] {
    const { active } = this
    const others = Array.from(this.outputs.values()).filter((output) => output !== active)
    const selected = active.recent.concat(others.flatMap((output) => output.recent))
    const hidden = Array.from(this.outputs.values()).flatMap((output) =>
      output.workspaces
        .filter((space) => space !== output.selected)
        .flatMap((space) => space.recent),
    )
    return selected.concat(hidden)
  }

  /** `/dev/console` is in front in Console mode: no client has focus or is presented. */
  get kioskConsole(): boolean {
    if (this.shell !== ShellMode.Console || !this.consoleAvailable) return false
    return this.consoleActive || this.frontId === null
  }

  windowsOf(ids: readonly string[]): WmWindow[] {
    return ids.map((id) => this.windows.get(id)!)
  }

  outputOf(win: WmWindow): OutputState {
    return this.outputs.get(win.output)!
  }

  workspaceOf(win: WmWindow): WorkspaceState {
    return this.outputOf(win).workspace(win.workspaceId)!
  }

  presented(win: WmWindow): boolean {
    return !win.requested.minimized && win.workspaceId === this.outputOf(win).selected.id
  }

  /** Desktop mode on a phone draws one app at a time. */
  single(output: OutputState): boolean {
    return this.shell === ShellMode.Desktop && formFactorOf(output.viewport) === FormFactor.Mobile
  }

  /** The output that `win` floats free on, or `null` where a layout, a phone or a kiosk places it. */
  floatingDesktop(win: WmWindow): OutputState | null {
    if (this.shell !== ShellMode.Desktop || !this.presented(win)) return null
    const output = this.outputOf(win)
    const floating = output.layout === LayoutMode.Floating && !this.single(output)
    return floating ? output : null
  }

  /** Puts `win` in front on its output, which keyboard focus goes to. */
  raise(win: WmWindow): void {
    const output = this.outputOf(win)
    output.selected.raise(win.id)
    this.activeId = output.id
  }

  /** Output transfers carry focus and size. A move within an output also keeps the position,
   * and leaves the selected workspace alone. */
  relocate(win: WmWindow, to: OutputState, space = to.selected): void {
    const from = this.workspaceOf(win)
    const rect = from.floating.getRect(win.id)
    const placedIn = from.floating.placedIn(win.id)
    const fraction = from.scroll.get(win.id) ?? DEFAULT_SCROLL_FRACTION
    const inFront = this.frontId === win.id
    from.leave(win.id)
    space.join(win.id, win.requested.minimized, inFront)
    if (inFront && space === to.selected) this.activeId = to.id
    this.windows.set(win.id, { ...win, output: to.id, workspaceId: space.id })
    space.scroll.set(win.id, fraction)
    if (!rect) return
    if (win.output === to.id) return space.floating.setRect(win.id, rect, placedIn)
    space.floating.ensureWindow(win.id, computeWorkArea(to.viewport), win.constraints, rect)
  }
}
