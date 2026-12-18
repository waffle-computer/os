import { WindowStateFlag, type WindowRect, type WindowStateFlagValue } from '../contract'
import { LayoutConst } from './geometry'
import { overlayFills } from './layout-fill'
import {
  Presentation,
  WindowFill,
  type OutputPolicyInput,
  type Placement,
  type PolicyResult,
} from './model'

export const SplitAxis = {
  Horizontal: 'horizontal',
  Vertical: 'vertical',
} as const

export type SplitAxisValue = (typeof SplitAxis)[keyof typeof SplitAxis]

export const SplitNodeKind = {
  Leaf: 'leaf',
  Branch: 'branch',
} as const

/** Two nodes beside each other; `first` has `ratio` of the room. */
export interface SplitBranch {
  readonly kind: typeof SplitNodeKind.Branch
  readonly axis: SplitAxisValue
  readonly ratio: number
  readonly first: SplitNode
  readonly second: SplitNode
}

export type SplitNode =
  | { readonly kind: typeof SplitNodeKind.Leaf; readonly windowId: string }
  | SplitBranch

/** JSON form of a split tree whose leaves name windows by a caller-chosen key. */
export type SerializedSplit =
  | { readonly leaf: string }
  | {
      readonly axis: SplitAxisValue
      readonly ratio: number
      readonly first: SerializedSplit
      readonly second: SerializedSplit
    }

const DEFAULT_RATIO = 0.5
export const MIN_SPLIT_RATIO = 0.05
export const MAX_SPLIT_RATIO = 0.95

const TILING_STATES: readonly WindowStateFlagValue[] = [
  WindowStateFlag.TiledLeft,
  WindowStateFlag.TiledRight,
  WindowStateFlag.TiledTop,
  WindowStateFlag.TiledBottom,
]

export class TilingSplitTree {
  #root: SplitNode | null = null
  #revision = 0

  get root(): SplitNode | null {
    return this.#root
  }

  get revision(): number {
    return this.#revision
  }

  insert(windowId: string, targetId: string | null, workArea: WindowRect): void {
    if (this.contains(windowId)) return
    this.#revision++
    if (this.#root === null) {
      this.#root = { kind: SplitNodeKind.Leaf, windowId }
      return
    }
    const rects = this.computeRects(workArea, 0)
    const anchor =
      targetId && this.contains(targetId) ? targetId : largestLeafId(rects, firstLeafId(this.#root))
    const anchorRect = rects.get(anchor) ?? workArea
    const axis: SplitAxisValue =
      anchorRect.width >= anchorRect.height ? SplitAxis.Horizontal : SplitAxis.Vertical
    this.#root = splitLeaf(this.#root, anchor, { windowId, axis, leads: false })
  }

  remove(windowId: string): void {
    if (!this.#root || !this.contains(windowId)) return
    this.#revision++
    this.#root = removeLeaf(this.#root, windowId)
  }

  contains(windowId: string): boolean {
    return this.#root !== null && nodeContains(this.#root, windowId)
  }

  computeRects(workArea: WindowRect, gap?: number): Map<string, WindowRect> {
    return this.#root ? tileRects(this.#root, workArea, gap) : new Map<string, WindowRect>()
  }

  /** Replaces the tree with `root`, which holds the same windows. */
  arrange(root: SplitNode): void {
    this.#root = root
    this.#revision++
  }

  /** Serializes with `keyOf` naming each leaf; leaves it maps to `null` are pruned. */
  toJSON(keyOf: (windowId: string) => string | null): SerializedSplit | null {
    if (!this.#root) return null
    return serializeNode(this.#root, keyOf)
  }

  /** Replaces the tree with `json`, keeping only leaves `idOf` maps to a window. */
  replaceFromJSON(json: SerializedSplit, idOf: (key: string) => string | null): void {
    this.#root = deserializeNode(json, idOf)
    this.#revision++
  }
}

/** The area of `workArea` that tiles share. */
function tiledArea(workArea: WindowRect, pad: number): WindowRect {
  return {
    x: workArea.x + pad,
    y: workArea.y + pad,
    width: Math.max(1, workArea.width - pad * 2),
    height: Math.max(1, workArea.height - pad * 2),
  }
}

/** Where every window of the tree `root` goes. */
export function tileRects(
  root: SplitNode,
  workArea: WindowRect,
  gap: number = LayoutConst.DesktopGapPx,
): Map<string, WindowRect> {
  const out = new Map<string, WindowRect>()
  layoutNode(root, tiledArea(workArea, gap > 0 ? LayoutConst.DesktopPaddingPx : 0), gap, out)
  return out
}

function serializeNode(
  node: SplitNode,
  keyOf: (windowId: string) => string | null,
): SerializedSplit | null {
  if (node.kind === SplitNodeKind.Leaf) {
    const key = keyOf(node.windowId)
    return key === null ? null : { leaf: key }
  }
  const first = serializeNode(node.first, keyOf)
  const second = serializeNode(node.second, keyOf)
  if (first === null) return second
  if (second === null) return first
  return { axis: node.axis, ratio: node.ratio, first, second }
}

function deserializeNode(
  json: SerializedSplit,
  idOf: (key: string) => string | null,
): SplitNode | null {
  if ('leaf' in json) {
    const windowId = idOf(json.leaf)
    return windowId === null ? null : { kind: SplitNodeKind.Leaf, windowId }
  }
  const first = deserializeNode(json.first, idOf)
  const second = deserializeNode(json.second, idOf)
  if (first === null) return second
  if (second === null) return first
  const ratio = Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, json.ratio))
  return { kind: SplitNodeKind.Branch, axis: json.axis, ratio, first, second }
}

function firstLeafId(node: SplitNode): string {
  if (node.kind === SplitNodeKind.Leaf) return node.windowId
  return firstLeafId(node.first)
}

function largestLeafId(rects: ReadonlyMap<string, WindowRect>, fallback: string): string {
  let bestId = fallback
  let bestArea = -1
  for (const [id, rect] of rects) {
    const area = rect.width * rect.height
    if (area > bestArea) {
      bestArea = area
      bestId = id
    }
  }
  return bestId
}

export function nodeContains(node: SplitNode, id: string): boolean {
  if (node.kind === SplitNodeKind.Leaf) return node.windowId === id
  return nodeContains(node.first, id) || nodeContains(node.second, id)
}

/** A window that takes half of what stands in a node: the first half when it `leads`. */
export interface NewTile {
  readonly windowId: string
  readonly axis: SplitAxisValue
  readonly leads: boolean
}

/** `node` and the new tile beside each other, each half of the room `node` had. */
export function splitNode(node: SplitNode, { windowId, axis, leads }: NewTile): SplitNode {
  const tile: SplitNode = { kind: SplitNodeKind.Leaf, windowId }
  const [first, second] = leads ? [tile, node] : [node, tile]
  return { kind: SplitNodeKind.Branch, axis, ratio: DEFAULT_RATIO, first, second }
}

/** Splits the tile of `targetId` in two. */
export function splitLeaf(node: SplitNode, targetId: string, tile: NewTile): SplitNode {
  if (node.kind === SplitNodeKind.Leaf) {
    return node.windowId === targetId ? splitNode(node, tile) : node
  }
  return {
    ...node,
    first: splitLeaf(node.first, targetId, tile),
    second: splitLeaf(node.second, targetId, tile),
  }
}

/** The tree without `targetId`: what stood beside it takes its room. */
export function removeLeaf(node: SplitNode, targetId: string): SplitNode | null {
  if (node.kind === SplitNodeKind.Leaf) {
    return node.windowId === targetId ? null : node
  }
  const first = removeLeaf(node.first, targetId)
  const second = removeLeaf(node.second, targetId)
  if (first === null) return second
  if (second === null) return first
  return { ...node, first, second }
}

function layoutNode(
  node: SplitNode,
  area: WindowRect,
  gap: number,
  out: Map<string, WindowRect>,
): void {
  if (node.kind === SplitNodeKind.Leaf) {
    out.set(node.windowId, area)
    return
  }
  if (node.axis === SplitAxis.Horizontal) {
    const firstW = Math.max(1, Math.round((area.width - gap) * node.ratio))
    const secondW = Math.max(1, area.width - gap - firstW)
    layoutNode(node.first, { x: area.x, y: area.y, width: firstW, height: area.height }, gap, out)
    layoutNode(
      node.second,
      { x: area.x + firstW + gap, y: area.y, width: secondW, height: area.height },
      gap,
      out,
    )
    return
  }
  const firstH = Math.max(1, Math.round((area.height - gap) * node.ratio))
  const secondH = Math.max(1, area.height - gap - firstH)
  layoutNode(node.first, { x: area.x, y: area.y, width: area.width, height: firstH }, gap, out)
  layoutNode(
    node.second,
    { x: area.x, y: area.y + firstH + gap, width: area.width, height: secondH },
    gap,
    out,
  )
}

/** Puts every window into the tree; a first population balances by the largest leaf. */
export function syncTilingTree(input: OutputPolicyInput, tree: TilingSplitTree): void {
  const initialPopulate = tree.root === null
  for (const win of input.windows) {
    if (tree.contains(win.id)) continue
    tree.insert(win.id, initialPopulate ? null : input.frontId, input.work)
  }
}

export function solveTiling(input: OutputPolicyInput, tree: TilingSplitTree): PolicyResult {
  syncTilingTree(input, tree)
  const rects = tree.computeRects(input.work)
  const placements = new Map<string, Placement>()
  for (let i = 0; i < input.windows.length; i++) {
    const id = input.windows[i]!.id
    const rect = rects.get(id)
    if (!rect) continue
    placements.set(id, {
      rect,
      zIndex: i + 1,
      visible: true,
      borderless: false,
      configure: {
        width: rect.width,
        height: Math.max(1, rect.height - LayoutConst.TitleBarHeightPx),
      },
      baseStates: TILING_STATES,
      fill: WindowFill.None,
    })
  }
  overlayFills(input, placements, 0)
  return {
    placements,
    presentation: Presentation.Windows,
    appRect: null,
    activeId: input.frontId,
    scrollLeft: null,
    stripWidth: null,
  }
}
