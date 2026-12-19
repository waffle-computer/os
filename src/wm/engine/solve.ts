import { LayoutMode } from '../contract'
import { computeWorkArea } from './geometry'
import { solveFloating } from './layout-floating'
import { solveKiosk } from './layout-kiosk'
import { solveScrolling } from './layout-scrolling'
import { solveSingle } from './layout-single'
import { solveTiling } from './layout-tiling'
import { ShellMode, type OutputPolicyInput, type PolicyResult } from './model'
import type { OutputState } from './outputs'
import type { WmState } from './state'

/** Lays `output` out with the policy that the shell mode, the device and its layout ask for. */
export function solveOutput(
  state: WmState,
  output: OutputState,
  context: Pick<OutputPolicyInput, 'focusedId' | 'overview' | 'anchor'>,
): PolicyResult {
  const frontId = output.recent[0] ?? null
  const input: OutputPolicyInput = {
    viewport: output.viewport,
    layout: output.layout,
    work: computeWorkArea(output.viewport),
    windows: state.windowsOf(output.order),
    frontId,
    recentIds: output.recent,
    ...context,
  }
  if (state.shell === ShellMode.Console)
    return solveKiosk(input, state.kioskConsole ? null : frontId)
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
