import type { WindowConstraints, WindowRect } from '../contract'
import { Region, type RegionValue } from './commands'
import { clampSizeToConstraints, type Point } from './geometry'

/** A narrow strip on either side of the work edge. A longer stretch along it reaches a corner. */
const EDGE_PX = 12
const CORNER_PX = 48

/** A pointer well past the desktop can still move a floating window by its title bar. */
export function regionAt(work: WindowRect, pointer: Point): RegionValue | null {
  const left = pointer.x - work.x
  const right = work.width - left
  const top = pointer.y - work.y
  const bottom = work.height - top
  const depth = Math.min(left, right, top, bottom)
  if (Math.abs(depth) > EDGE_PX) return null

  const nearLeft = left <= Math.min(CORNER_PX, work.width / 4)
  const nearRight = right <= Math.min(CORNER_PX, work.width / 4)
  const nearTop = top <= Math.min(CORNER_PX, work.height / 4)
  const nearBottom = bottom <= Math.min(CORNER_PX, work.height / 4)
  if (nearLeft && nearTop) return Region.TopLeftQuarter
  if (nearRight && nearTop) return Region.TopRightQuarter
  if (nearLeft && nearBottom) return Region.BottomLeftQuarter
  if (nearRight && nearBottom) return Region.BottomRightQuarter
  if (depth === left) return Region.LeftHalf
  if (depth === right) return Region.RightHalf
  return depth === top ? Region.TopHalf : Region.BottomHalf
}

type Bounds = readonly [left: number, top: number, right: number, bottom: number]

const BOUNDS: Readonly<Record<RegionValue, Bounds>> = {
  [Region.LeftHalf]: [0, 0, 1 / 2, 1],
  [Region.RightHalf]: [1 / 2, 0, 1, 1],
  [Region.TopHalf]: [0, 0, 1, 1 / 2],
  [Region.BottomHalf]: [0, 1 / 2, 1, 1],
  [Region.TopLeftQuarter]: [0, 0, 1 / 2, 1 / 2],
  [Region.TopRightQuarter]: [1 / 2, 0, 1, 1 / 2],
  [Region.BottomLeftQuarter]: [0, 1 / 2, 1 / 2, 1],
  [Region.BottomRightQuarter]: [1 / 2, 1 / 2, 1, 1],
  [Region.LeftThird]: [0, 0, 1 / 3, 1],
  [Region.CenterThird]: [1 / 3, 0, 2 / 3, 1],
  [Region.RightThird]: [2 / 3, 0, 1, 1],
}

/** Keep the named edge flush when a client cannot take the requested size. */
function offset(start: number, end: number, span: number, size: number): number {
  if (start === 0) return 0
  if (end === 1) return Math.max(0, span - size)
  return Math.max(0, Math.round((span - size) / 2))
}

/** Round shared boundaries once so adjacent regions meet even on odd-sized outputs. */
export function regionRect(
  region: RegionValue,
  work: WindowRect,
  limits: WindowConstraints,
): WindowRect {
  const [left, top, right, bottom] = BOUNDS[region]
  const { width, height } = clampSizeToConstraints(
    Math.round(work.width * right) - Math.round(work.width * left),
    Math.round(work.height * bottom) - Math.round(work.height * top),
    limits,
  )
  return {
    x: work.x + offset(left, right, work.width, width),
    y: work.y + offset(top, bottom, work.height, height),
    width,
    height,
  }
}
