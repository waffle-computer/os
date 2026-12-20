import { computeWorkArea } from './geometry'
import type { WmWindow } from './model'
import { moveBefore } from './order'
import type { OutputState } from './outputs'
import { WM_SNAPSHOT_VERSION, type WmSnapshotWindow, type WmStateSnapshot } from './snapshot'
import type { SerializedSplit } from './layout-tiling'
import type { WmState } from './state'

/** What a later session restores: the windows that have a restore key, and their outputs. */
export function serializeState(state: WmState, consoleOpen: boolean): WmStateSnapshot {
  const keyOf = (id: string) => state.windows.get(id)?.restoreKey ?? null
  const windows = state.windowsOf(state.windowIds).filter((win) => win.restoreKey !== null)
  return {
    version: WM_SNAPSHOT_VERSION,
    shell: state.shell,
    outputs: Array.from(state.outputs.values(), (output) => ({
      id: output.id,
      layout: output.layout,
      tiling: output.tiling.toJSON(keyOf),
    })),
    windows: windows.map((win) => {
      const output = state.outputOf(win)
      return {
        restoreKey: win.restoreKey!,
        output: win.output,
        kind: win.kind,
        rect: output.floating.getRect(win.id) ?? null,
        requested: win.requested,
        scrollFraction: output.scroll.get(win.id) ?? null,
      }
    }),
    focusOrder: state.recentIds.map(keyOf).filter((key) => key !== null),
    consoleOpen,
  }
}

function rankOf(keys: readonly string[]): ReadonlyMap<string, number> {
  return new Map(keys.map((key, rank) => [key, rank]))
}

/**
 * Placements from a restored snapshot that wait for their windows. Each is applied once, to the
 * first window that shows up with its restore key, until `discard()`.
 */
export class SessionRestore {
  readonly #state: WmState
  /** Moves a window to another output. */
  readonly #relocate: (win: WmWindow, to: OutputState) => void
  readonly #windows = new Map<string, WmSnapshotWindow>()
  readonly #tiling = new Map<string, SerializedSplit>()
  #focusRank: ReadonlyMap<string, number> = new Map()
  #windowRank: ReadonlyMap<string, number> = new Map()

  constructor(state: WmState, relocate: (win: WmWindow, to: OutputState) => void) {
    this.#state = state
    this.#relocate = relocate
  }

  get pending(): boolean {
    return this.#windows.size > 0 || this.#tiling.size > 0
  }

  install(snapshot: WmStateSnapshot): void {
    this.discard()
    for (const win of snapshot.windows) this.#windows.set(win.restoreKey, win)
    for (const output of snapshot.outputs) {
      if (output.tiling) this.#tiling.set(output.id, output.tiling)
    }
    this.#focusRank = rankOf(snapshot.focusOrder)
    this.#windowRank = rankOf(snapshot.windows.map((win) => win.restoreKey))
    const state = this.#state
    state.shell = snapshot.shell
    for (const entry of snapshot.outputs) {
      const output = state.outputs.get(entry.id)
      if (output) output.layout = entry.layout
    }
    for (const id of state.windowIds) this.apply(id)
  }

  discard(): void {
    this.#windows.clear()
    this.#tiling.clear()
    this.#focusRank = new Map()
    this.#windowRank = new Map()
  }

  /** Puts window `id` where the snapshot had it, if one waits for it. */
  apply(id: string): void {
    const state = this.#state
    const win = state.windows.get(id)
    const placement = win?.restoreKey ? this.#take(win.restoreKey) : undefined
    if (!win || !placement) return
    const placed = state.outputs.get(placement.output)
    if (placed && placed.id !== win.output) this.#relocate(win, placed)
    const moved = state.windows.get(id)!
    state.windows.set(id, { ...moved, requested: placement.requested })
    const output = state.outputOf(moved)
    const next = this.#follower(placement.restoreKey, output.order)
    if (next !== undefined) output.order = moveBefore(output.order, id, next)
    const work = computeWorkArea(output.viewport)
    if (placement.rect) output.floating.placeRestored(id, placement.rect, work, moved.constraints)
    if (placement.scrollFraction !== null) output.scroll.set(id, placement.scrollFraction)
    this.#applyTiling(output)
    this.#applyFocus()
  }

  #take(restoreKey: string): WmSnapshotWindow | undefined {
    const placement = this.#windows.get(restoreKey)
    this.#windows.delete(restoreKey)
    return placement
  }

  #keyOf(id: string): string | null {
    return this.#state.windows.get(id)?.restoreKey ?? null
  }

  /** Rebuilds the output's split tree from the pending one, then appends windows it lacks. */
  #applyTiling(output: OutputState): void {
    const pending = this.#tiling.get(output.id)
    if (!pending) return
    const keyToId = new Map<string, string>()
    for (const { id, restoreKey } of this.#state.windowsOf(output.order)) {
      if (restoreKey !== null) keyToId.set(restoreKey, id)
    }
    output.tiling.replaceFromJSON(pending, (key) => keyToId.get(key) ?? null)
    if (output.tiling.root === null) return
    const work = computeWorkArea(output.viewport)
    for (const id of output.order) output.tiling.insert(id, null, work)
  }

  /** The first of the windows `ids` that the snapshot has after the one `restoreKey` names. */
  #follower(restoreKey: string, ids: readonly string[]): string | undefined {
    const rank = this.#windowRank.get(restoreKey) ?? Infinity
    return ids.find((id) => (this.#windowRank.get(this.#keyOf(id) ?? '') ?? -1) > rank)
  }

  /**
   * The window the snapshot had focused last, of those that are back, has keyboard focus. Windows
   * it does not rank keep their place after the ones it does.
   */
  #applyFocus(): void {
    const state = this.#state
    const unranked = this.#focusRank.size
    const rank = (id: string) => this.#focusRank.get(this.#keyOf(id) ?? '') ?? unranked
    const recent = state.recentIds.toSorted((a, b) => rank(a) - rank(b))
    for (const output of state.outputs.values()) {
      output.recent = recent.filter((id) => state.windows.get(id)!.output === output.id)
    }
    const [front] = recent
    if (front !== undefined) state.activeId = state.windows.get(front)!.output
  }
}
