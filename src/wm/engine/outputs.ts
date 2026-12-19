import { LayoutMode, type LayoutModeValue, type ViewportMetrics } from '../contract'
import { FloatingLayoutState } from './layout-floating'
import { TilingSplitTree } from './layout-tiling'

/** One output's viewport, its windows, and the persistent state of every layout policy. */
export interface OutputState {
  readonly id: string
  viewport: ViewportMetrics
  layout: LayoutModeValue
  /** Its windows in window order: new ones go last, and only commands and a restore move one. */
  order: readonly string[]
  /** The same windows, most recently focused first: the first is in front. */
  recent: readonly string[]
  /** Floating rects survive layout swaps so returning to floating restores them. */
  readonly floating: FloatingLayoutState
  /** Scrolling column width fractions. */
  readonly scroll: Map<string, number>
  readonly tiling: TilingSplitTree
}

export function createOutputState(
  id: string,
  viewport: ViewportMetrics,
  titleBarHeightPx: number,
  layout: LayoutModeValue = LayoutMode.Floating,
): OutputState {
  return {
    id,
    viewport,
    layout,
    order: [],
    recent: [],
    floating: new FloatingLayoutState(titleBarHeightPx),
    scroll: new Map(),
    tiling: new TilingSplitTree(),
  }
}

/** Adds window `id`, in front of the others or behind them. */
export function joinOutput(output: OutputState, id: string, inFront: boolean): void {
  output.order = output.order.concat(id)
  output.recent = inFront ? [id].concat(output.recent) : output.recent.concat(id)
}

export function leaveOutput(output: OutputState, id: string): void {
  const stays = (other: string) => other !== id
  output.order = output.order.filter(stays)
  output.recent = output.recent.filter(stays)
  output.floating.remove(id)
  output.tiling.remove(id)
  output.scroll.delete(id)
}
