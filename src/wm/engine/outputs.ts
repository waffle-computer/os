import { LayoutMode, type LayoutModeValue, type ViewportMetrics } from '../contract'
import { computeWorkArea } from './geometry'
import { FloatingLayoutState } from './layout-floating'
import { TilingSplitTree, type SerializedSplit } from './layout-tiling'
import type { WmSnapshotWindow, WmStateSnapshot } from './snapshot'

/** One output's viewport, active layout and the persistent state of every layout policy. */
export interface OutputState {
  readonly id: string
  viewport: ViewportMetrics
  layout: LayoutModeValue
  /** Floating rects survive layout swaps so returning to floating restores them. */
  readonly floating: FloatingLayoutState
  /** Scrolling column width fractions. */
  readonly scroll: Map<string, number>
  readonly tiling: TilingSplitTree
}

export function createOutputState(
  id: string,
  viewport: ViewportMetrics,
  layout: LayoutModeValue = LayoutMode.Floating,
): OutputState {
  return {
    id,
    viewport,
    layout,
    floating: new FloatingLayoutState(),
    scroll: new Map(),
    tiling: new TilingSplitTree(),
  }
}

/**
 * Placements from a restored snapshot that wait for their windows. Each is applied once, to the
 * first window that shows up with its restore key, until `discard()`.
 */
export class OutputRestore {
  readonly #windows = new Map<string, WmSnapshotWindow>()
  readonly #tiling = new Map<string, SerializedSplit>()
  #focusRank: ReadonlyMap<string, number> = new Map()

  install(snapshot: WmStateSnapshot): void {
    this.discard()
    for (const win of snapshot.windows) this.#windows.set(win.restoreKey, win)
    for (const output of snapshot.outputs) {
      if (output.tiling) this.#tiling.set(output.id, output.tiling)
    }
    this.#focusRank = new Map(snapshot.focusOrder.map((key, rank) => [key, rank]))
  }

  discard(): void {
    this.#windows.clear()
    this.#tiling.clear()
    this.#focusRank = new Map()
  }

  take(restoreKey: string): WmSnapshotWindow | undefined {
    const placement = this.#windows.get(restoreKey)
    this.#windows.delete(restoreKey)
    return placement
  }

  /** Rebuilds the output's split tree from the pending one, then appends windows it lacks. */
  applyTiling(
    output: OutputState,
    keyToId: ReadonlyMap<string, string>,
    ids: readonly string[],
  ): void {
    const pending = this.#tiling.get(output.id)
    if (!pending) return
    output.tiling.replaceFromJSON(pending, (key) => keyToId.get(key) ?? null)
    if (output.tiling.root === null) return
    const work = computeWorkArea(output.viewport)
    for (const id of ids) output.tiling.insert(id, null, work)
  }

  /** Orders the MRU by the snapshot's focus order; windows it does not rank keep their place after. */
  orderFocus(mru: readonly string[], keyOf: (id: string) => string | null): readonly string[] {
    if (this.#focusRank.size === 0) return mru
    const unranked = this.#focusRank.size
    const rankOf = (id: string) => {
      const key = keyOf(id)
      const rank = key === null ? undefined : this.#focusRank.get(key)
      return rank ?? unranked
    }
    return mru.toSorted((a, b) => rankOf(a) - rankOf(b))
  }
}
