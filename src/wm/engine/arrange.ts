import { LayoutMode, type WindowRect } from '../contract'
import {
  DestinationKind,
  Direction,
  WmCommandKind,
  type ArrangeCommand,
  type Destination,
  type DirectionValue,
  type PlaceCommand,
  type RegionValue,
  type SizeCommand,
  type StepCommand,
  type SwapCommand,
} from './commands'
import { sameRect, sameSize, type Point, type Size } from './geometry'
import { requestedFill } from './layout-fill'
import {
  placedFrame,
  sizedFrame,
  snappedFrame,
  steppedFrame,
  type FloatingFrame,
} from './layout-floating'
import { DEFAULT_SCROLL_FRACTION, nextScrollFraction } from './layout-scrolling'
import { SplitAxis, tileRects, type SplitAxisValue, type SplitNode } from './layout-tiling'
import { WindowFill, type WmWindow } from './model'
import { moveBefore, sameIds } from './order'
import type { OutputState } from './outputs'
import { placeTile, REGION_SIDE, sameTiles, sizeTile, swapTiles, tileBeside } from './tiles'

/** Why a command can't move or size its window now. */
export const Refusal = {
  /** The layout or phone has no such move. */
  WrongLayout: 'wrong-layout',
  /** No window on that side, or none to share the desktop with. */
  NothingThere: 'nothing-there',
  /** It would change nothing. */
  AlreadyThere: 'already-there',
  /** It can't go, grow or shrink any further that way. */
  AtLimit: 'at-limit',
  /** A maximized or fullscreen window covers the others, or is the one to move. */
  Filled: 'filled',
  /** The window, or the one to put it by, has closed or is in another group. */
  Closed: 'closed',
} as const

export type RefusalValue = (typeof Refusal)[keyof typeof Refusal]

export const ArrangeResultKind = {
  /** It has another place in its group's order. */
  Ordered: 'ordered',
  Swapped: 'swapped',
  /** It has one side of what was another window's tile. */
  Beside: 'beside',
  /** It has a named part of the desktop. */
  Region: 'region',
  /** It floats in another place. */
  Moved: 'moved',
  Sized: 'sized',
  Refused: 'refused',
} as const

/** What became of an arrange command. */
export type ArrangeResult =
  | {
      readonly kind: typeof ArrangeResultKind.Ordered
      /** Its place among `count` windows, from 1. */
      readonly place: number
      readonly count: number
    }
  | { readonly kind: typeof ArrangeResultKind.Swapped; readonly other: string }
  | {
      readonly kind: typeof ArrangeResultKind.Beside
      readonly other: string
      readonly side: DirectionValue
    }
  | { readonly kind: typeof ArrangeResultKind.Region; readonly region: RegionValue }
  | {
      readonly kind: typeof ArrangeResultKind.Moved
      /** The way it took a step, or `null` when it was put somewhere. */
      readonly direction: DirectionValue | null
    }
  | {
      readonly kind: typeof ArrangeResultKind.Sized
      readonly axis: SplitAxisValue
      /** Its share of the desktop's width or height, up to 1. */
      readonly share: number
    }
  | { readonly kind: typeof ArrangeResultKind.Refused; readonly reason: RefusalValue }

export interface ArrangeReport {
  readonly command: ArrangeCommand
  readonly result: ArrangeResult
}

type Arranged = Exclude<ArrangeResult, { readonly kind: typeof ArrangeResultKind.Refused }>

/** What a command would do: nothing, and why, or its `result` once `apply` runs. */
export type ArrangePlan =
  | { readonly refusal: RefusalValue }
  | { readonly refusal: null; readonly result: Arranged; apply(): void }

/** The windows a command works among: its window's group, as that is laid out now. */
export interface ArrangeGroup {
  readonly output: OutputState
  readonly order: readonly string[]
  readonly work: WindowRect
  /** One app at a time, on a phone. */
  readonly single: boolean
  /** Every window of the group. */
  readonly windows: readonly WmWindow[]
  /** The frame of one that floats. */
  floating(win: WmWindow): FloatingFrame
}

export function refuse(refusal: RefusalValue): ArrangePlan {
  return { refusal }
}

function plan(result: Arranged, apply: () => void): ArrangePlan {
  return { refusal: null, result, apply }
}

/** The other window a command names, if it names one. */
function otherOf(command: ArrangeCommand): string | null {
  if (command.kind === WmCommandKind.Swap) return command.other
  if (command.kind !== WmCommandKind.Place) return null
  return command.to.kind === DestinationKind.Beside ? command.to.windowId : null
}

/**
 * What `command` would do to `win` in its group as it is now. Nothing changes until the plan is
 * applied, so `WmEngine.check` and `run` answer from the same code.
 */
export function planArrange(
  group: ArrangeGroup,
  win: WmWindow,
  command: ArrangeCommand,
): ArrangePlan {
  const { output } = group
  const other = otherOf(command)
  if (other === win.id) return refuse(Refusal.AlreadyThere)
  if (other !== null && !group.order.includes(other)) return refuse(Refusal.Closed)
  if (group.single) return planOrder(group, command)
  if (output.layout === LayoutMode.Floating) return planFloating(group, win, command)
  // A filled window covers the others, so nothing they did would show.
  if (group.windows.some(isFilled)) return refuse(Refusal.Filled)
  if (output.layout === LayoutMode.Scrolling) return planColumn(group, command)
  return planTile(group, command)
}

function isFilled(win: WmWindow): boolean {
  return requestedFill(win) !== WindowFill.None
}

/** Where windows stand in a row: columns, and a phone's cards. */
function planOrder(group: ArrangeGroup, command: ArrangeCommand): ArrangePlan {
  switch (command.kind) {
    case WmCommandKind.Step:
      return stepInOrder(group, command)
    case WmCommandKind.Place:
      return placeInOrder(group, command)
    case WmCommandKind.Swap:
      return swapInOrder(group, command)
    case WmCommandKind.Size:
      return refuse(Refusal.WrongLayout)
  }
}

/** A row has only a left and a right. */
function isSideways(direction: DirectionValue): boolean {
  return direction === Direction.Left || direction === Direction.Right
}

/** `order` with `id` right beside `other`, which is another window in it. */
function besideIn(
  order: readonly string[],
  id: string,
  other: string,
  side: DirectionValue,
): readonly string[] {
  if (side === Direction.Left) return moveBefore(order, id, other)
  const others = order.filter((each) => each !== id)
  return moveBefore(order, id, others[others.indexOf(other) + 1] ?? null)
}

function reorder(group: ArrangeGroup, id: string, order: readonly string[]): ArrangePlan {
  if (sameIds(order, group.order)) return refuse(Refusal.AlreadyThere)
  const place = order.indexOf(id) + 1
  return plan({ kind: ArrangeResultKind.Ordered, place, count: order.length }, () => {
    group.output.order = order
  })
}

function stepInOrder(group: ArrangeGroup, { id, direction }: StepCommand): ArrangePlan {
  if (!isSideways(direction)) return refuse(Refusal.WrongLayout)
  const { order } = group
  const next = order[order.indexOf(id) + (direction === Direction.Left ? -1 : 1)]
  if (next === undefined) return refuse(Refusal.NothingThere)
  return reorder(group, id, besideIn(order, id, next, direction))
}

function placeInOrder(group: ArrangeGroup, { id, to }: PlaceCommand): ArrangePlan {
  if (to.kind !== DestinationKind.Beside || !isSideways(to.side)) return refuse(Refusal.WrongLayout)
  return reorder(group, id, besideIn(group.order, id, to.windowId, to.side))
}

function swapInOrder(group: ArrangeGroup, { id, other }: SwapCommand): ArrangePlan {
  const { order, output } = group
  const next = order.with(order.indexOf(id), other)
  next[order.indexOf(other)] = id
  return plan({ kind: ArrangeResultKind.Swapped, other }, () => {
    output.order = next
  })
}

function planColumn(group: ArrangeGroup, command: ArrangeCommand): ArrangePlan {
  if (command.kind !== WmCommandKind.Size) return planOrder(group, command)
  const { output, work } = group
  const { id, axis, delta } = command
  if (axis !== SplitAxis.Horizontal) return refuse(Refusal.WrongLayout)
  const share = nextScrollFraction(output.scroll.get(id) ?? DEFAULT_SCROLL_FRACTION, delta, work)
  if (share === null) return refuse(Refusal.AtLimit)
  return plan({ kind: ArrangeResultKind.Sized, axis, share }, () => {
    output.scroll.set(id, share)
  })
}

/** Where a tile can go. */
type TileDestination = Exclude<Destination, { readonly kind: typeof DestinationKind.Position }>

/** The tiles a command changes. */
interface Tiles {
  readonly group: ArrangeGroup
  readonly root: SplitNode
}

function planTile(group: ArrangeGroup, command: ArrangeCommand): ArrangePlan {
  const { tiling } = group.output
  const { root } = tiling
  // Windows get their tiles when a frame is solved, which ones added in this very run wait for.
  const tiled = [command.id, otherOf(command) ?? command.id].every((id) => tiling.contains(id))
  if (root === null || !tiled) return refuse(Refusal.NothingThere)
  const tiles = { group, root }
  switch (command.kind) {
    case WmCommandKind.Step:
      return stepTile(tiles, command)
    case WmCommandKind.Place:
      return placeInTiles(tiles, command)
    case WmCommandKind.Swap:
      return swapTile(tiles, command.id, command.other)
    case WmCommandKind.Size:
      return sizeInTiles(tiles, command)
  }
}

function retile({ group, root }: Tiles, next: SplitNode, result: Arranged): ArrangePlan {
  if (sameTiles(next, root)) return refuse(Refusal.AlreadyThere)
  return plan(result, () => group.output.tiling.arrange(next))
}

function swapTile(tiles: Tiles, id: string, other: string): ArrangePlan {
  return retile(tiles, swapTiles(tiles.root, id, other), {
    kind: ArrangeResultKind.Swapped,
    other,
  })
}

function stepTile(tiles: Tiles, { id, direction }: StepCommand): ArrangePlan {
  const { output, work } = tiles.group
  const other = tileBeside(output.tiling.computeRects(work), id, direction, output.recent)
  return other === null ? refuse(Refusal.NothingThere) : swapTile(tiles, id, other)
}

function placeInTiles({ group, root }: Tiles, { id, to }: PlaceCommand): ArrangePlan {
  if (to.kind === DestinationKind.Position) return refuse(Refusal.WrongLayout)
  const side = to.kind === DestinationKind.Region ? REGION_SIDE[to.region] : to.side
  if (!side) return refuse(Refusal.WrongLayout)
  const next = placeTile(root, id, to.kind === DestinationKind.Beside ? to.windowId : null, side)
  // The only window has no other to share the desktop with.
  if (next === null) return refuse(Refusal.NothingThere)
  return retile({ group, root }, next, placedAt(to))
}

function placedAt(to: TileDestination): Arranged {
  if (to.kind === DestinationKind.Region) {
    return { kind: ArrangeResultKind.Region, region: to.region }
  }
  return { kind: ArrangeResultKind.Beside, other: to.windowId, side: to.side }
}

function sizeInTiles(tiles: Tiles, { id, axis, delta }: SizeCommand): ArrangePlan {
  const { output, work } = tiles.group
  const rects = output.tiling.computeRects(work)
  const next = sizeTile(tiles.root, id, axis, delta, rects)
  if (next === null) return refuse(Refusal.AtLimit)
  const sized = tileRects(next, work).get(id)!
  // What is left before the limit can be a fraction of a pixel, which moves no edge.
  if (sameSize(sized, rects.get(id)!)) return refuse(Refusal.AtLimit)
  return retile(tiles, next, {
    kind: ArrangeResultKind.Sized,
    axis,
    share: shareOf(sized, work, axis),
  })
}

/** How much of `work` a window of this size takes along `axis`. */
function shareOf({ width, height }: Size, work: Size, axis: SplitAxisValue): number {
  return Math.min(1, axis === SplitAxis.Horizontal ? width / work.width : height / work.height)
}

function planFloating(group: ArrangeGroup, win: WmWindow, command: ArrangeCommand): ArrangePlan {
  // Windows overlap here, so one that fills the desktop is in the way of no other.
  const filled = isFilled(win) ? refuse(Refusal.Filled) : null
  switch (command.kind) {
    case WmCommandKind.Step:
      return filled ?? stepFloating(group, win, command)
    case WmCommandKind.Size:
      return filled ?? sizeFloating(group, win, command)
    case WmCommandKind.Place:
      if (command.to.kind === DestinationKind.Beside) return refuse(Refusal.WrongLayout)
      if (command.to.kind === DestinationKind.Region)
        return filled ?? snapFloating(group, win, command.to.region)
      return filled ?? placeFloating(group, win, command.to)
    case WmCommandKind.Swap:
      return refuse(Refusal.WrongLayout)
  }
}

function snapFloating(
  { work, output }: ArrangeGroup,
  win: WmWindow,
  region: RegionValue,
): ArrangePlan {
  const { floating } = output
  const next = snappedFrame(region, work, win.constraints, floating.titleBarHeightPx)
  const stored = floating.getRect(win.id)
  if (stored && sameRect(stored, next)) return refuse(Refusal.AlreadyThere)
  return plan({ kind: ArrangeResultKind.Region, region }, () => floating.setRect(win.id, next))
}

function stepFloating(group: ArrangeGroup, win: WmWindow, { direction }: StepCommand): ArrangePlan {
  const next = steppedFrame(group.floating(win), direction, group.work)
  if (next === null) return refuse(Refusal.AtLimit)
  return moveFloating(group, win, next, direction)
}

function placeFloating(group: ArrangeGroup, win: WmWindow, { x, y }: Point): ArrangePlan {
  const next = placedFrame(group.floating(win), x, y, group.work)
  if (next === null) return refuse(Refusal.AlreadyThere)
  return moveFloating(group, win, next, null)
}

function moveFloating(
  { output, work }: ArrangeGroup,
  win: WmWindow,
  next: WindowRect,
  direction: DirectionValue | null,
): ArrangePlan {
  return plan({ kind: ArrangeResultKind.Moved, direction }, () =>
    output.floating.setRect(win.id, next, work),
  )
}

function sizeFloating(
  group: ArrangeGroup,
  win: WmWindow,
  { axis, delta }: SizeCommand,
): ArrangePlan {
  const { output, work } = group
  const next = sizedFrame(group.floating(win), axis, delta, win, work)
  if (next === null) return refuse(Refusal.AtLimit)
  return plan({ kind: ArrangeResultKind.Sized, axis, share: shareOf(next, work, axis) }, () =>
    output.floating.setRect(win.id, next, work),
  )
}
