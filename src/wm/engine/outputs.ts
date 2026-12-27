import { LayoutMode, type LayoutModeValue, type ViewportMetrics } from '../contract'
import { WmCommandKind, type WorkspaceCommand } from './commands'
import { FloatingLayoutState } from './layout-floating'
import { TilingSplitTree } from './layout-tiling'
import type { WmSnapshotOutput } from './snapshot'

export const DEFAULT_WORKSPACE = 'default'
export const WORKSPACE_LIMIT = 64
export const KEY_LENGTH_LIMIT = 256

/** Membership includes minimized windows. Only the others take part in order and focus. */
export class WorkspaceState {
  readonly id: string
  readonly floating: FloatingLayoutState
  readonly scroll = new Map<string, number>()
  readonly tiling = new TilingSplitTree()
  windowIds: readonly string[] = []
  recent: readonly string[] = []

  constructor(id: string, floating: FloatingLayoutState) {
    this.id = id
    this.floating = floating
  }

  forkFloating(): WorkspaceState {
    const staged = new WorkspaceState(this.id, this.floating.fork())
    staged.windowIds = this.windowIds
    staged.recent = this.recent
    for (const [id, width] of this.scroll) staged.scroll.set(id, width)
    return staged
  }

  get order(): readonly string[] {
    if (this.recent.length === this.windowIds.length) return this.windowIds
    const presented = new Set(this.recent)
    return this.windowIds.filter((id) => presented.has(id))
  }

  /** Reordering the strip leaves minimized windows in their slots. */
  reorder(order: readonly string[]): void {
    if (this.windowIds.length === order.length) {
      this.windowIds = order
      return
    }
    const presented = new Set(order)
    let index = 0
    this.windowIds = this.windowIds.map((id) => (presented.has(id) ? order[index++]! : id))
  }

  join(id: string, minimized: boolean, inFront: boolean): void {
    this.windowIds = this.windowIds.concat(id)
    if (minimized) return
    this.recent = inFront ? [id].concat(this.recent) : this.recent.concat(id)
  }

  raise(id: string): void {
    this.recent = [id].concat(this.recent.filter((other) => other !== id))
  }

  minimize(id: string): void {
    this.recent = this.recent.filter((other) => other !== id)
    this.tiling.remove(id)
  }

  leave(id: string): void {
    this.windowIds = this.windowIds.filter((other) => other !== id)
    this.minimize(id)
    this.floating.remove(id)
    this.scroll.delete(id)
  }
}

/** The output owns the viewport and layout. Its layout and arrangement policies see only the
 * selected workspace. Membership changes and restore address a workspace explicitly. */
export class OutputState {
  readonly id: string
  viewport: ViewportMetrics
  layout: LayoutModeValue
  workspaces: readonly WorkspaceState[]
  selected: WorkspaceState

  constructor(
    id: string,
    viewport: ViewportMetrics,
    titleBarHeightPx: number,
    layout: LayoutModeValue = LayoutMode.Floating,
  ) {
    this.id = id
    this.viewport = viewport
    this.layout = layout
    this.selected = new WorkspaceState(DEFAULT_WORKSPACE, new FloatingLayoutState(titleBarHeightPx))
    this.workspaces = [this.selected]
  }

  forkFloating(): OutputState {
    const staged = new OutputState(
      this.id,
      this.viewport,
      this.floating.titleBarHeightPx,
      this.layout,
    )
    staged.selected = this.selected.forkFloating()
    staged.workspaces = this.workspaces.map((space) =>
      space === this.selected ? staged.selected : space,
    )
    return staged
  }

  get order(): readonly string[] {
    return this.selected.order
  }

  set order(ids: readonly string[]) {
    this.selected.reorder(ids)
  }

  get recent(): readonly string[] {
    return this.selected.recent
  }

  get floating(): FloatingLayoutState {
    return this.selected.floating
  }

  get tiling(): TilingSplitTree {
    return this.selected.tiling
  }

  get scroll(): Map<string, number> {
    return this.selected.scroll
  }

  get liveWindowIds(): readonly string[] {
    if (this.workspaces.length === 1) return this.selected.windowIds
    return this.workspaces.flatMap((space) => space.windowIds)
  }

  workspace(id: string): WorkspaceState | undefined {
    if (id === this.selected.id) return this.selected
    return this.workspaces.find((space) => space.id === id)
  }

  change(command: WorkspaceCommand): boolean {
    const id = command.workspaceId
    const space = this.workspace(id)
    if (command.kind === WmCommandKind.CreateWorkspace) {
      if (!id || id.length > KEY_LENGTH_LIMIT || space || this.workspaces.length >= WORKSPACE_LIMIT)
        return false
      this.selected = this.#newWorkspace(id)
      this.workspaces = this.workspaces.concat(this.selected)
      return true
    }
    if (!space) return false
    if (command.kind === WmCommandKind.RemoveWorkspace) return this.#remove(space)
    if (command.kind === WmCommandKind.ReorderWorkspace) return this.#reorder(space, command.index)
    if (this.selected === space) return false
    this.selected = space
    return true
  }

  restoreWorkspaces(saved: WmSnapshotOutput, moveClients: (ids: readonly string[]) => void): void {
    const spaces = saved.workspaces.map(({ id }) => this.workspace(id) ?? this.#newWorkspace(id))
    this.layout = saved.layout
    this.selected = spaces.find((space) => space.id === saved.activeWorkspaceId)!
    // Relocation needs both the new selection and the old workspace each client came from.
    for (const old of this.workspaces) {
      if (!spaces.includes(old)) moveClients(old.windowIds)
    }
    this.workspaces = spaces
  }

  #newWorkspace(id: string): WorkspaceState {
    return new WorkspaceState(id, new FloatingLayoutState(this.floating.titleBarHeightPx))
  }

  #remove(space: WorkspaceState): boolean {
    if (space.windowIds.length || this.workspaces.length === 1) return false
    const index = this.workspaces.indexOf(space)
    this.workspaces = this.workspaces.toSpliced(index, 1)
    if (space === this.selected) this.selected = this.workspaces[index] ?? this.workspaces.at(-1)!
    return true
  }

  #reorder(space: WorkspaceState, index: number): boolean {
    if (!Number.isInteger(index) || index < 0 || index >= this.workspaces.length) return false
    if (this.workspaces[index] === space) return false
    const next = this.workspaces.filter((each) => each !== space)
    next.splice(index, 0, space)
    this.workspaces = next
    return true
  }
}
