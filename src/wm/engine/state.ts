import { LayoutMode, type LayoutModeValue, type ViewportMetrics } from '../contract'
import { computeWorkArea, FormFactor, formFactorOf, LayoutConst } from './geometry'
import { DEFAULT_SCROLL_FRACTION } from './layout-scrolling'
import { MAIN_OUTPUT, ShellMode, type ShellModeValue, type WmWindow } from './model'
import { createOutputState, joinOutput, leaveOutput, type OutputState } from './outputs'

/**
 * What the window manager is about: every window, the outputs they are on, and which of those has
 * keyboard focus. Only the engine changes it, through commands.
 */
export class WmState {
  shell: ShellModeValue
  readonly windows = new Map<string, WmWindow>()
  readonly outputs = new Map<string, OutputState>()
  /** The output whose window was focused last, which keyboard focus stays on while it has one. */
  activeId = MAIN_OUTPUT
  /** Kiosk policy (Console mode): `/dev/console` is in front instead of a client. */
  consoleActive = true

  readonly titleBarHeightPx: number

  constructor(
    shell: ShellModeValue,
    viewport: ViewportMetrics,
    layout?: LayoutModeValue,
    titleBarHeightPx: number = LayoutConst.TitleBarHeightPx,
  ) {
    if (!Number.isSafeInteger(titleBarHeightPx) || titleBarHeightPx < 1) {
      throw new RangeError('titleBarHeightPx must be a positive integer')
    }
    this.titleBarHeightPx = titleBarHeightPx
    this.shell = shell
    this.outputs.set(
      MAIN_OUTPUT,
      createOutputState(MAIN_OUTPUT, viewport, titleBarHeightPx, layout),
    )
  }

  get main(): OutputState {
    return this.outputs.get(MAIN_OUTPUT)!
  }

  /** The output that keyboard focus is on: the last one used, or another once that has no window. */
  get active(): OutputState {
    const last = this.outputs.get(this.activeId)
    if (last && last.recent.length > 0) return last
    const outputs = Array.from(this.outputs.values())
    return outputs.find((output) => output.recent.length > 0) ?? outputs[0]!
  }

  /** The window in front on the output that has keyboard focus. */
  get frontId(): string | null {
    return this.active.recent[0] ?? null
  }

  /** Window ids in window order, output by output. */
  get windowIds(): readonly string[] {
    return Array.from(this.outputs.values()).flatMap((output) => output.order)
  }

  /** Every window, the ones of the output with keyboard focus first, then most recently used. */
  get recentIds(): readonly string[] {
    const { active } = this
    const others = Array.from(this.outputs.values()).filter((output) => output !== active)
    return active.recent.concat(others.flatMap((output) => output.recent))
  }

  /** `/dev/console` is in front in Console mode: no client has focus or is presented. */
  get kioskConsole(): boolean {
    return this.shell === ShellMode.Console && (this.consoleActive || this.windows.size === 0)
  }

  windowsOf(ids: readonly string[]): WmWindow[] {
    return ids.map((id) => this.windows.get(id)!)
  }

  outputOf(win: WmWindow): OutputState {
    return this.outputs.get(win.output)!
  }

  /** Desktop mode on a phone draws one app at a time. */
  single(output: OutputState): boolean {
    return this.shell === ShellMode.Desktop && formFactorOf(output.viewport) === FormFactor.Mobile
  }

  /** The output that `win` floats free on, or `null` where a layout, a phone or a kiosk places it. */
  floatingDesktop(win: WmWindow): OutputState | null {
    if (this.shell !== ShellMode.Desktop) return null
    const output = this.outputOf(win)
    const floating = output.layout === LayoutMode.Floating && !this.single(output)
    return floating ? output : null
  }

  /** Puts `win` in front on its output, which keyboard focus goes to. */
  raise(win: WmWindow): void {
    const output = this.outputOf(win)
    output.recent = [win.id].concat(output.recent.filter((other) => other !== win.id))
    this.activeId = output.id
  }

  /** Moves `win` to another output, keeping its floating size, and keyboard focus if it has that. */
  relocate(win: WmWindow, to: OutputState): void {
    const from = this.outputOf(win)
    const rect = from.floating.getRect(win.id)
    const fraction = from.scroll.get(win.id) ?? DEFAULT_SCROLL_FRACTION
    const inFront = this.frontId === win.id
    leaveOutput(from, win.id)
    joinOutput(to, win.id, inFront)
    if (inFront) this.activeId = to.id
    this.windows.set(win.id, { ...win, output: to.id })
    to.scroll.set(win.id, fraction)
    if (!rect) return
    const size = { width: rect.width, height: rect.height }
    to.floating.ensureWindow(win.id, computeWorkArea(to.viewport), win.constraints, size)
  }
}
