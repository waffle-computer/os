import { LayoutMode, type LayoutModeValue, type ViewportMetrics } from '../contract'
import { computeWorkArea } from './geometry'
import { FloatingLayoutState } from './layout-floating'
import { TilingSplitTree, type SerializedSplit } from './layout-tiling'
import type { WmSnapshotWindow, WmStateSnapshot } from './snapshot'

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
  layout: LayoutModeValue = LayoutMode.Floating,
): OutputState {
  return {
    id,
    viewport,
    layout,
    order: [],
    recent: [],
    floating: new FloatingLayoutState(),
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

function rankOf(keys: readonly string[]): ReadonlyMap<string, number> {
  return new Map(keys.map((key, rank) => [key, rank]))
}

/**
 * Placements from a restored snapshot that wait for their windows. Each is applied once, to the
 * first window that shows up with its restore key, until `discard()`.
 */
export class OutputRestore {
  readonly #windows = new Map<string, WmSnapshotWindow>()
  readonly #tiling = new Map<string, SerializedSplit>()
  #focusRank: ReadonlyMap<string, number> = new Map()
  #windowRank: ReadonlyMap<string, number> = new Map()

  install(snapshot: WmStateSnapshot): void {
    this.discard()
    for (const win of snapshot.windows) this.#windows.set(win.restoreKey, win)
    for (const output of snapshot.outputs) {
      if (output.tiling) this.#tiling.set(output.id, output.tiling)
    }
    this.#focusRank = rankOf(snapshot.focusOrder)
    this.#windowRank = rankOf(snapshot.windows.map((win) => win.restoreKey))
  }

  discard(): void {
    this.#windows.clear()
    this.#tiling.clear()
    this.#focusRank = new Map()
    this.#windowRank = new Map()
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

  /** The first of the windows `ids` that the snapshot has after the one `restoreKey` names. */
  follower(
    restoreKey: string,
    ids: readonly string[],
    keyOf: (id: string) => string | null,
  ): string | undefined {
    const rank = this.#windowRank.get(restoreKey) ?? Infinity
    return ids.find((id) => (this.#windowRank.get(keyOf(id) ?? '') ?? -1) > rank)
  }

  /** Orders the MRU by the snapshot's focus order; windows it does not rank keep their place after. */
  orderFocus(mru: readonly string[], keyOf: (id: string) => string | null): readonly string[] {
    if (this.#focusRank.size === 0) return mru
    const unranked = this.#focusRank.size
    const rank = (id: string) => this.#focusRank.get(keyOf(id) ?? '') ?? unranked
    return mru.toSorted((a, b) => rank(a) - rank(b))
  }
}
