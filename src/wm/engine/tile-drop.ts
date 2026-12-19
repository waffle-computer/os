import type { WindowRect } from '../contract'
import {
  DestinationKind,
  Direction,
  Region,
  WmCommandKind,
  type Destination,
  type DirectionValue,
  type Drop,
  type RegionValue,
} from './commands'
import { distanceTo, nearestTo, type Point } from './geometry'
import { DEFAULT_RATIO, tiledArea } from './layout-tiling'
import { DESKTOP_EDGE_SHARE, partOf, REGION_SIDE } from './tiles'

/** This close to an edge of the desktop, a window goes along all of that edge. */
const DESKTOP_EDGE_PX = 32
/** This close to an edge of a tile, as a share of its shorter side, it splits that tile. */
const SPLIT_SHARE = 0.3

/** The half of the desktop on that side. */
function regionOn(side: DirectionValue): RegionValue {
  return Object.values(Region).find((region) => REGION_SIDE[region] === side)!
}

interface Side {
  readonly side: DirectionValue
  /** How far in from that side; negative for a point past it. */
  readonly depth: number
}

/** The side of `rect` that `point` is nearest to, or furthest past. */
function nearestSide({ x, y, width, height }: WindowRect, point: Point): Side {
  const sides: readonly Side[] = [
    { side: Direction.Left, depth: point.x - x },
    { side: Direction.Right, depth: x + width - point.x },
    { side: Direction.Up, depth: point.y - y },
    { side: Direction.Down, depth: y + height - point.y },
  ]
  return sides.reduce((best, each) => (each.depth < best.depth ? each : best))
}

/** A held tile, the pointer that holds it, and the tiles as they are while it does. */
export interface HeldTile {
  readonly id: string
  readonly pointer: Point
  /** Every window's tile, that of the held one included. */
  readonly tiles: ReadonlyMap<string, WindowRect>
  readonly work: WindowRect
}

/**
 * What letting a tile go does: it takes one side of the tile under the pointer, trades places with
 * it from its middle, or goes along an edge of the desktop. Its own tile comes first, as the title
 * bar of one at the top is already by that edge. The hint marks what the pointer is on, which is
 * not where the window ends up: the tiles close up behind it.
 */
export function tileDrop({ id, pointer, tiles, work }: HeldTile): Drop | null {
  if (distanceTo(tiles.get(id)!, pointer) === 0) return null
  const place = (to: Destination, hint: WindowRect): Drop => ({
    command: { kind: WmCommandKind.Place, id, to },
    hint,
  })
  const edge = nearestSide(work, pointer)
  if (edge.depth < DESKTOP_EDGE_PX) {
    return place(
      { kind: DestinationKind.Region, region: regionOn(edge.side) },
      partOf(tiledArea(work), edge.side, DESKTOP_EDGE_SHARE),
    )
  }
  const other = nearestTo(tiles, pointer)
  if (other === id) return null
  const tile = tiles.get(other)!
  const { side, depth } = nearestSide(tile, pointer)
  if (depth < SPLIT_SHARE * Math.min(tile.width, tile.height)) {
    return place(
      { kind: DestinationKind.Beside, windowId: other, side },
      partOf(tile, side, DEFAULT_RATIO),
    )
  }
  return { command: { kind: WmCommandKind.Swap, id, other }, hint: tile }
}
