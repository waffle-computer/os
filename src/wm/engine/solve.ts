import { LayoutMode } from '../contract'
import type { Configures, WindowConfigure } from './configures'
import {
  buildOutputView,
  buildWindowView,
  type OutputView,
  type WindowView,
  type WmFrame,
} from './frame'
import { computeWorkArea } from './geometry'
import { frameHeight, requestedFill } from './layout-fill'
import { solveFloating } from './layout-floating'
import { solveScrolling } from './layout-scrolling'
import { solveSingle } from './layout-single'
import { solveTiling } from './layout-tiling'
import {
  WindowFill,
  type OutputPolicyInput,
  type Placement,
  type PolicyResult,
  type WmWindow,
} from './model'
import type { OutputState } from './outputs'
import type { WmState } from './state'

type SolveContext = Pick<OutputPolicyInput, 'focusedId' | 'overview' | 'anchor'>

/** Only selected, unminimized windows go through layout. Every client keeps a frame and can
 * still receive a protocol reply, including one that mapped directly into the background. */
export function solveOutputs(
  state: WmState,
  prev: WmFrame,
  context: SolveContext,
  resizingId: string | null,
  history: Configures,
) {
  const windows = new Map<string, WindowView>()
  const outputs = new Map<string, OutputView>()
  const configures: WindowConfigure[] = []
  for (const output of state.outputs.values()) {
    const order = output.order
    const result = solveOutput(state, output, order, context)
    const summary = buildOutputView(output, order, result, prev.outputs.get(output.id))
    outputs.set(output.id, summary)
    for (const id of summary.liveWindowIds) {
      const win = state.windows.get(id)!
      const placement = result.placements.get(id)
      const last = prev.windows.get(id)
      const frame = placement ?? hiddenPlacement(state, win, prev, last)
      const title = frame.borderless ? 0 : state.titleBarHeightPx
      const view = buildWindowView(win, frame, title, context.focusedId, resizingId, last)
      windows.set(id, view)
      const configure = history.next(win, placement, view)
      if (!configure) continue
      configures.push(configure)
      if (configure.force) state.replied(win)
    }
  }
  return { windows, outputs, configures }
}

const HIDDEN_Z = 0

function hiddenPlacement(
  state: WmState,
  win: WmWindow,
  prev: WmFrame,
  last?: WindowView,
): Placement {
  // Freeze a departing column in its own viewport. Later solves must not subtract another strip.
  const offset = last?.visible ? prev.outputs.get(last.output)?.scrollLeft : null
  const rect = last?.rect ??
    state.workspaceOf(win).floating.getRect(win.id) ?? {
      x: 0,
      y: 0,
      width: win.committed.width || win.constraints.minWidth,
      height: win.committed.height
        ? frameHeight(win.committed.height, state.titleBarHeightPx)
        : win.constraints.minHeight,
    }
  return {
    rect: offset ? { ...rect, x: rect.x - offset } : rect,
    zIndex: last?.zIndex ?? HIDDEN_Z,
    visible: false,
    borderless: last?.borderless ?? false,
    baseStates: [],
    fill: last ? requestedFill({ requested: last }) : WindowFill.None,
  }
}

/** Lays `output` out with the policy that the device and its layout ask for. */
function solveOutput(
  state: WmState,
  output: OutputState,
  order: readonly string[],
  context: SolveContext,
): PolicyResult {
  const input: OutputPolicyInput = {
    viewport: output.viewport,
    layout: output.layout,
    work: computeWorkArea(output.viewport),
    windows: state.windowsOf(order),
    frontId: output.recent[0] ?? null,
    recentIds: output.recent,
    ...context,
  }
  if (state.single(output)) return solveSingle(input)
  switch (output.layout) {
    case LayoutMode.Floating:
      return solveFloating(input, output.floating)
    case LayoutMode.Scrolling:
      return solveScrolling(input, output.scroll)
    case LayoutMode.Tiling:
      return solveTiling(input, output.tiling)
  }
}
