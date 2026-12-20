export const LayerKind = {
  /** One Wayland connection's grabbed `xdg_popup` chain. */
  PopupChain: 'popup-chain',
  /** A pending host confirmation request (banners are not layers). */
  Confirm: 'confirm',
  Launcher: 'launcher',
  ConsolePanel: 'console-panel',
  Overview: 'overview',
} as const

export type LayerKindValue = (typeof LayerKind)[keyof typeof LayerKind]

export const DismissReason = {
  Escape: 'escape',
  OutsidePress: 'outside-press',
  /** Closed because its parent layer closed. */
  ParentClosed: 'parent-closed',
  /** Closed by its owner; the owner is not told again. */
  Owner: 'owner',
} as const

export type DismissReasonValue = (typeof DismissReason)[keyof typeof DismissReason]

export interface LayerEntry {
  readonly id: string
  readonly kind: LayerKindValue
  readonly parentId: string | null
  readonly connectionGen: number | null
  /** Keyboard focus leaves every window while the layer is open. */
  readonly holdsFocus: boolean
  readonly dismissOnEscape: boolean
  readonly dismissOnOutside: boolean
}

/**
 * The phone's app overview: every window as a card. It holds keyboard focus, so no client or
 * terminal takes keys while it is open, and only `Escape` or the overview itself closes it.
 */
export const OVERVIEW_LAYER: LayerEntry = {
  id: 'overview',
  kind: LayerKind.Overview,
  parentId: null,
  connectionGen: null,
  holdsFocus: true,
  dismissOnEscape: true,
  dismissOnOutside: false,
}

export interface RemovedLayer {
  readonly layer: LayerEntry
  readonly reason: DismissReasonValue
}

/** The only record of what is open above windows, bottom to top. */
export class LayerStack {
  #entries: readonly LayerEntry[] = []

  /** Replaced (never mutated) on change, so frames can share it. */
  get entries(): readonly LayerEntry[] {
    return this.#entries
  }

  has(id: string): boolean {
    return this.#entries.some((entry) => entry.id === id)
  }

  get holdsFocus(): boolean {
    return this.#entries.some((entry) => entry.holdsFocus)
  }

  open(layer: LayerEntry): boolean {
    if (this.has(layer.id)) return false
    if (layer.parentId !== null && !this.has(layer.parentId)) return false
    this.#entries = this.#entries.concat(layer)
    return true
  }

  /** Removes `id` and its descendants; descendants come first in the result. */
  remove(id: string, reason: DismissReasonValue): RemovedLayer[] {
    const target = this.#entries.find((entry) => entry.id === id)
    if (!target) return []
    const doomed = this.#subtree(id)
    this.#entries = this.#entries.filter((entry) => !doomed.has(entry.id))
    const childReason = reason === DismissReason.Owner ? DismissReason.ParentClosed : reason
    const removed: RemovedLayer[] = []
    for (const entry of Array.from(doomed.values()).toReversed()) {
      removed.push({ layer: entry, reason: entry.id === id ? reason : childReason })
    }
    return removed
  }

  /** The topmost layer that `Escape` dismisses. */
  escapeTarget(): LayerEntry | undefined {
    return this.#entries.findLast((entry) => entry.dismissOnEscape)
  }

  /**
   * The topmost outside-dismissable layer that a press is outside of, counting presses inside
   * any of its descendants as inside it. When `scopeLayerIds` is set, only layers in that set
   * are eligible for dismissal.
   */
  outsidePressTarget(
    insideLayerIds: ReadonlySet<string>,
    scopeLayerIds?: ReadonlySet<string>,
  ): LayerEntry | undefined {
    for (const entry of this.#entries.toReversed()) {
      const subtree = this.#subtree(entry.id)
      const inside = Array.from(subtree.keys()).some((id) => insideLayerIds.has(id))
      if (inside) return undefined
      if (scopeLayerIds && !scopeLayerIds.has(entry.id)) continue
      if (entry.dismissOnOutside) return entry
    }
    return undefined
  }

  /** `id` and every descendant, parents before children. */
  #subtree(id: string): Map<string, LayerEntry> {
    const out = new Map<string, LayerEntry>()
    for (const entry of this.#entries) {
      const parentIn = entry.parentId !== null && out.has(entry.parentId)
      if (entry.id === id || parentIn) out.set(entry.id, entry)
    }
    return out
  }
}
