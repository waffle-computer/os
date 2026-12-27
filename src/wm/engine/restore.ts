import { computeWorkArea } from './geometry'
import type { SerializedSplit } from './layout-tiling'
import type { OutputState, WorkspaceState } from './outputs'
import {
  WM_SNAPSHOT_VERSION,
  type WmSnapshotOutput,
  type WmSnapshotWindow,
  type WmStateSnapshot,
} from './snapshot'
import type { WmState } from './state'

/** Only restore keys cross boots. Even empty workspaces keep their identity and position. */
export function serializeState(state: WmState): WmStateSnapshot {
  const keyOf = (id: string) => state.windows.get(id)?.restoreKey ?? null
  const windows = state.windowsOf(state.windowIds).filter((win) => win.restoreKey !== null)
  return {
    version: WM_SNAPSHOT_VERSION,
    shell: state.shell,
    outputs: Array.from(state.outputs.values(), (output) => ({
      id: output.id,
      layout: output.layout,
      activeWorkspaceId: output.selected.id,
      workspaces: output.workspaces.map((space) => ({
        id: space.id,
        tiling: space.tiling.toJSON(keyOf),
      })),
    })),
    windows: windows.map((win) => {
      const space = state.workspaceOf(win)
      return {
        restoreKey: win.restoreKey!,
        output: win.output,
        workspaceId: space.id,
        kind: win.kind,
        rect: space.floating.getRect(win.id) ?? null,
        requested: win.requested,
        scrollFraction: space.scroll.get(win.id) ?? null,
      }
    }),
    focusOrder: state.recentIds.map(keyOf).filter((key) => key !== null),
  }
}

function rankOf(keys: readonly string[]): ReadonlyMap<string, number> {
  return new Map(keys.map((key, rank) => [key, rank]))
}

/** Each saved placement applies once, to the first window that presents its restore key. */
export class SessionRestore {
  readonly #state: WmState
  readonly #windows = new Map<string, WmSnapshotWindow>()
  readonly #tiling = new Map<WorkspaceState, SerializedSplit>()
  #focusRank: ReadonlyMap<string, number> = new Map()
  #windowRank: ReadonlyMap<string, number> = new Map()

  constructor(state: WmState) {
    this.#state = state
  }

  get pending(): boolean {
    return this.#windows.size > 0
  }

  install(snapshot: WmStateSnapshot): void {
    this.discard()
    for (const win of snapshot.windows) this.#windows.set(win.restoreKey, win)
    this.#focusRank = rankOf(snapshot.focusOrder)
    this.#windowRank = rankOf(snapshot.windows.map((win) => win.restoreKey))
    this.#state.shell = snapshot.shell
    for (const entry of snapshot.outputs) {
      const output = this.#state.outputs.get(entry.id)
      if (output) this.#installOutput(output, entry)
    }
    for (const id of this.#state.windowIds) this.apply(id)
  }

  #installOutput(output: OutputState, saved: WmSnapshotOutput): void {
    output.layout = saved.layout
    const spaces = saved.workspaces.map(({ id, tiling }) => {
      const space = output.workspace(id) ?? output.create(id)
      if (tiling && this.pending) this.#tiling.set(space, tiling)
      return space
    })
    output.selected = output.workspace(saved.activeWorkspaceId)!
    // Keep unsaved clients alive if a previous workspace no longer exists.
    for (const old of output.workspaces) {
      if (spaces.includes(old)) continue
      for (const win of this.#state.windowsOf(old.windowIds)) this.#state.relocate(win, output)
    }
    output.workspaces = spaces
  }

  discard(): void {
    this.#windows.clear()
    this.#tiling.clear()
    this.#focusRank = new Map()
    this.#windowRank = new Map()
  }

  apply(id: string): void {
    const state = this.#state
    const win = state.windows.get(id)
    const saved = win?.restoreKey ? this.#windows.get(win.restoreKey) : undefined
    if (!win || !saved) return
    this.#windows.delete(saved.restoreKey)
    const output = state.outputs.get(saved.output) ?? state.outputOf(win)
    const destination = output.id === saved.output ? output.workspace(saved.workspaceId) : undefined
    const space = destination ?? output.selected
    state.workspaceOf(win).leave(id)
    state.windows.set(id, {
      ...win,
      output: output.id,
      workspaceId: space.id,
      requested: saved.requested,
    })
    space.join(id, saved.requested.minimized, false)
    space.windowIds = this.#ordered(space.windowIds, this.#windowRank)
    space.recent = this.#ordered(space.recent, this.#focusRank)
    const work = computeWorkArea(output.viewport)
    if (saved.rect) space.floating.placeRestored(id, saved.rect, work, win.constraints)
    if (saved.scrollFraction !== null) space.scroll.set(id, saved.scrollFraction)
    this.#applyTiling(output, space)
    this.#applyFocus()
    if (!this.pending) this.discard()
  }

  #rank(id: string, ranks: ReadonlyMap<string, number>): number {
    const key = this.#state.windows.get(id)?.restoreKey
    return key ? (ranks.get(key) ?? ranks.size) : ranks.size
  }

  #ordered(ids: readonly string[], ranks: ReadonlyMap<string, number>): readonly string[] {
    return ids.toSorted((a, b) => this.#rank(a, ranks) - this.#rank(b, ranks))
  }

  /** Never accept a leaf from another workspace or a minimized client. */
  #applyTiling(output: OutputState, space: WorkspaceState): void {
    const pending = this.#tiling.get(space)
    if (!pending) return
    const keyToId = new Map<string, string>()
    const order = space.order
    for (const { id, restoreKey } of this.#state.windowsOf(order)) {
      if (restoreKey !== null) keyToId.set(restoreKey, id)
    }
    space.tiling.replaceFromJSON(pending, (key) => keyToId.get(key) ?? null)
    if (space.tiling.root === null) return
    const work = computeWorkArea(output.viewport)
    for (const id of order) space.tiling.insert(id, null, work)
  }

  /** Only the front of a selected workspace can recover global keyboard focus. */
  #applyFocus(): void {
    let best = this.#focusRank.size
    for (const output of this.#state.outputs.values()) {
      const front = output.recent[0]
      if (front === undefined) continue
      const rank = this.#rank(front, this.#focusRank)
      if (rank >= best) continue
      best = rank
      this.#state.activeId = output.id
    }
  }
}
