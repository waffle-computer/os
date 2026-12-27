import type { WindowRect } from '../contract'
import { Direction, Region, type DirectionValue, type RegionValue } from './commands'
import { LayoutConst } from './geometry'
import {
  MAX_SPLIT_RATIO,
  MIN_SPLIT_RATIO,
  nodeContains,
  removeLeaf,
  splitArea,
  SplitAxis,
  SplitNodeKind,
  splitLeaf,
  splitNode,
  type SplitAxisValue,
  type SplitBranch,
  type SplitNode,
} from './layout-tiling'

/** Trees as window commands leave them. Nothing here changes the tree it is given. */

/** A divider moves by this share of the room its two sides have. */
const DIVIDER_STEP = 0.05
/** No divider leaves a tile smaller than this. */
const MIN_TILE: Readonly<Record<SplitAxisValue, number>> = {
  [SplitAxis.Horizontal]: 240,
  [SplitAxis.Vertical]: 120,
}
/** Ratios closer than this are the same: steps there and back add up to a little more or less. */
const SAME_RATIO = 1e-6

/**
 * How much of the desktop a window takes that is put along one of its edges. The halves that
 * `Region` names are this share, for commands and drops alike.
 */
export const DESKTOP_EDGE_SHARE = 0.5

/** Only halves can split the root of the tile tree. */
export const REGION_SIDE: Readonly<Partial<Record<RegionValue, DirectionValue>>> = {
  [Region.LeftHalf]: Direction.Left,
  [Region.RightHalf]: Direction.Right,
  [Region.TopHalf]: Direction.Up,
  [Region.BottomHalf]: Direction.Down,
}

const SIDE_AXIS: Readonly<Record<DirectionValue, SplitAxisValue>> = {
  [Direction.Left]: SplitAxis.Horizontal,
  [Direction.Right]: SplitAxis.Horizontal,
  [Direction.Up]: SplitAxis.Vertical,
  [Direction.Down]: SplitAxis.Vertical,
}

/** Whether a window on that side of something comes before it. */
function leadsOn(side: DirectionValue): boolean {
  return side === Direction.Left || side === Direction.Up
}

/** The part of `area` on one `side` that a tile with `share` of it gets. */
export function partOf(area: WindowRect, side: DirectionValue, share: number): WindowRect {
  const leads = leadsOn(side)
  const [first, second] = splitArea(area, SIDE_AXIS[side], leads ? share : 1 - share)
  return leads ? first : second
}

/** The tree with windows `a` and `b` in each other's tile. */
export function swapTiles(node: SplitNode, a: string, b: string): SplitNode {
  if (node.kind === SplitNodeKind.Branch) {
    return { ...node, first: swapTiles(node.first, a, b), second: swapTiles(node.second, a, b) }
  }
  if (node.windowId === a) return { ...node, windowId: b }
  if (node.windowId === b) return { ...node, windowId: a }
  return node
}

/**
 * The tree with window `id` on one `side` of the tile of `beside`, or of everything else for
 * `null`. `null` when there is nothing else.
 */
export function placeTile(
  root: SplitNode,
  id: string,
  beside: string | null,
  side: DirectionValue,
): SplitNode | null {
  const rest = removeLeaf(root, id)
  if (rest === null) return null
  const tile = { windowId: id, axis: SIDE_AXIS[side], leads: leadsOn(side) }
  if (beside === null) return splitNode(rest, tile, DESKTOP_EDGE_SHARE)
  return splitLeaf(rest, beside, tile)
}

export function sameTiles(a: SplitNode, b: SplitNode): boolean {
  if (a.kind === SplitNodeKind.Leaf) {
    return b.kind === SplitNodeKind.Leaf && a.windowId === b.windowId
  }
  return (
    b.kind === SplitNodeKind.Branch &&
    a.axis === b.axis &&
    Math.abs(a.ratio - b.ratio) < SAME_RATIO &&
    sameTiles(a.first, b.first) &&
    sameTiles(a.second, b.second)
  )
}

/** How far `to` starts past the side of `from` in `direction`; negative for one not past it. */
function distance(from: WindowRect, to: WindowRect, direction: DirectionValue): number {
  switch (direction) {
    case Direction.Left:
      return from.x - (to.x + to.width)
    case Direction.Right:
      return to.x - (from.x + from.width)
    case Direction.Up:
      return from.y - (to.y + to.height)
    case Direction.Down:
      return to.y - (from.y + from.height)
  }
}

/** Whether something moving along `axis` from `a` would meet `b`. */
function inLine(a: WindowRect, b: WindowRect, axis: SplitAxisValue): boolean {
  if (axis === SplitAxis.Horizontal) return a.y < b.y + b.height && b.y < a.y + a.height
  return a.x < b.x + b.width && b.x < a.x + a.width
}

/** The window whose tile is next to `id` in `direction`: of several, the first in `recent`. */
export function tileBeside(
  rects: ReadonlyMap<string, WindowRect>,
  id: string,
  direction: DirectionValue,
  recent: readonly string[],
): string | null {
  const from = rects.get(id)
  if (!from) return null
  let best: string | null = null
  let nearest = Infinity
  for (const other of recent) {
    const to = rects.get(other)
    if (!to || !inLine(from, to, SIDE_AXIS[direction])) continue
    const away = distance(from, to, direction)
    if (away < 0 || away >= nearest) continue
    best = other
    nearest = away
  }
  return best
}

/** The divider nearest to window `id` that moves along `axis`. */
function dividerOf(node: SplitNode, id: string, axis: SplitAxisValue): SplitBranch | null {
  if (node.kind === SplitNodeKind.Leaf) return null
  const nearer = dividerOf(nodeContains(node.first, id) ? node.first : node.second, id, axis)
  if (nearer !== null) return nearer
  return node.axis === axis ? node : null
}

/** The least room along `axis` that keeps every tile in `node` at its smallest or larger. */
function leastRoom(node: SplitNode, axis: SplitAxisValue): number {
  if (node.kind === SplitNodeKind.Leaf) return MIN_TILE[axis]
  const first = leastRoom(node.first, axis)
  const second = leastRoom(node.second, axis)
  if (node.axis !== axis) return Math.max(first, second)
  return LayoutConst.DesktopGapPx + Math.max(first / node.ratio, second / (1 - node.ratio))
}

/** The room `node` has along `axis`. */
function roomOf(
  node: SplitNode,
  axis: SplitAxisValue,
  rects: ReadonlyMap<string, WindowRect>,
): number {
  if (node.kind === SplitNodeKind.Leaf) {
    const { width, height } = rects.get(node.windowId)!
    return axis === SplitAxis.Horizontal ? width : height
  }
  const first = roomOf(node.first, axis, rects)
  if (node.axis !== axis) return first
  return first + LayoutConst.DesktopGapPx + roomOf(node.second, axis, rects)
}

function withRatio(node: SplitNode, divider: SplitBranch, ratio: number): SplitNode {
  if (node.kind === SplitNodeKind.Leaf) return node
  if (node === divider) return { ...node, ratio }
  return {
    ...node,
    first: withRatio(node.first, divider, ratio),
    second: withRatio(node.second, divider, ratio),
  }
}

/**
 * The tree with the divider nearest to window `id` a step along, so that its side grows
 * (`delta` 1) or shrinks. `null` when no divider moves along `axis`, or that one can't go further.
 */
export function sizeTile(
  root: SplitNode,
  id: string,
  axis: SplitAxisValue,
  delta: -1 | 1,
  rects: ReadonlyMap<string, WindowRect>,
): SplitNode | null {
  const divider = dividerOf(root, id, axis)
  if (divider === null) return null
  const { ratio, first, second } = divider
  const room = Math.max(1, roomOf(divider, axis, rects) - LayoutConst.DesktopGapPx)
  const least = Math.max(MIN_SPLIT_RATIO, leastRoom(first, axis) / room)
  const most = Math.min(MAX_SPLIT_RATIO, 1 - leastRoom(second, axis) / room)
  const onward = nodeContains(first, id) === delta > 0
  const next = onward ? Math.min(ratio + DIVIDER_STEP, most) : Math.max(ratio - DIVIDER_STEP, least)
  const moves = onward ? next > ratio : next < ratio
  return moves ? withRatio(root, divider, next) : null
}
