import type { Rect } from './ports'
import {
  XdgPositionerAnchor,
  XdgPositionerConstraintAdjustment,
  XdgPositionerGravity,
} from './protocol/enums'

/** What an `xdg_positioner` says about where its popup goes. */
export interface PopupRules {
  readonly width: number
  readonly height: number
  /** The part of the parent that the popup opens from, in the parent's window geometry. */
  readonly anchorRect: Rect
  /** The edge or corner of `anchorRect` that the popup is at. */
  readonly anchor: number
  /** Which way the popup extends from there. */
  readonly gravity: number
  readonly constraintAdjustment: number
  readonly offsetX: number
  readonly offsetY: number
  /** The popup is to be placed again whenever its parent moves. */
  readonly isReactive: boolean
}

export const NO_RULES: PopupRules = {
  width: 0,
  height: 0,
  anchorRect: { x: 0, y: 0, width: 0, height: 0 },
  anchor: XdgPositionerAnchor.None,
  gravity: XdgPositionerGravity.None,
  constraintAdjustment: XdgPositionerConstraintAdjustment.None,
  offsetX: 0,
  offsetY: 0,
  isReactive: false,
}

/** An end of one axis: left or top, neither, right or bottom. */
const Side = { Start: -1, Middle: 0, End: 1 } as const
type SideValue = (typeof Side)[keyof typeof Side]

/** The values of `xdg_positioner.gravity` are those of `xdg_positioner.anchor`. */
const LEFT: readonly number[] = [
  XdgPositionerAnchor.Left,
  XdgPositionerAnchor.TopLeft,
  XdgPositionerAnchor.BottomLeft,
]
const RIGHT: readonly number[] = [
  XdgPositionerAnchor.Right,
  XdgPositionerAnchor.TopRight,
  XdgPositionerAnchor.BottomRight,
]
const TOP: readonly number[] = [
  XdgPositionerAnchor.Top,
  XdgPositionerAnchor.TopLeft,
  XdgPositionerAnchor.TopRight,
]
const BOTTOM: readonly number[] = [
  XdgPositionerAnchor.Bottom,
  XdgPositionerAnchor.BottomLeft,
  XdgPositionerAnchor.BottomRight,
]

function sideOf(value: number, starts: readonly number[], ends: readonly number[]): SideValue {
  if (starts.includes(value)) return Side.Start
  return ends.includes(value) ? Side.End : Side.Middle
}

interface Span {
  readonly start: number
  readonly size: number
}

/** The rules on one axis. */
interface AxisRules {
  readonly size: number
  readonly anchorSpan: Span
  readonly anchor: SideValue
  readonly gravity: SideValue
  readonly offset: number
  readonly canFlip: boolean
  readonly canSlide: boolean
  readonly canResize: boolean
}

const endOf = ({ start, size }: Span) => start + size

function isWithin(span: Span, area: Span): boolean {
  return span.start >= area.start && endOf(span) <= endOf(area)
}

function unadjusted({ size, anchorSpan, anchor, gravity, offset }: AxisRules): Span {
  const at = anchorSpan.start + Math.trunc((anchorSpan.size * (1 + anchor)) / 2)
  return { start: at - Math.trunc((size * (1 - gravity)) / 2) + offset, size }
}

const opposite = (side: SideValue): SideValue =>
  side === Side.Middle ? side : (-side as SideValue)

/**
 * Moves the span into the area. One that is larger than the area covers all of it, and one that
 * already does goes on in the direction of the gravity.
 */
function slide(span: Span, area: Span, gravity: SideValue): Span {
  const { size } = span
  const atStart = area.start
  const atEnd = endOf(area) - size
  if (span.start < atStart && endOf(span) > endOf(area)) {
    return { start: gravity === Side.Start ? atEnd : atStart, size }
  }
  const start = Math.max(Math.min(atStart, atEnd), Math.min(Math.max(atStart, atEnd), span.start))
  return { start, size }
}

/** The part of the span in the area, unless there is none. */
function cut(span: Span, area: Span): Span {
  const start = Math.max(span.start, area.start)
  const size = Math.min(endOf(span), endOf(area)) - start
  return size > 0 ? { start, size } : span
}

/** Flips, slides and resizes, in this order and as far as the client allows it. */
function placeOnAxis(rules: AxisRules, area: Span | null): Span {
  const { anchor, gravity } = rules
  const wanted = unadjusted(rules)
  if (!area || isWithin(wanted, area)) return wanted
  if (rules.canFlip) {
    const flipped = unadjusted({ ...rules, anchor: opposite(anchor), gravity: opposite(gravity) })
    if (isWithin(flipped, area)) return flipped
  }
  const moved = rules.canSlide ? slide(wanted, area, gravity) : wanted
  return rules.canResize ? cut(moved, area) : moved
}

/**
 * Where a popup goes that is to stay in `area`, all from the corner of its parent's window geometry.
 * Without an area it goes where the client wants it most.
 */
export function placePopup(rules: PopupRules, area: Rect | null): Rect {
  const { anchorRect, anchor, gravity, constraintAdjustment } = rules
  const can = (adjustment: number) => (constraintAdjustment & adjustment) !== 0
  const x = placeOnAxis(
    {
      size: rules.width,
      anchorSpan: { start: anchorRect.x, size: anchorRect.width },
      anchor: sideOf(anchor, LEFT, RIGHT),
      gravity: sideOf(gravity, LEFT, RIGHT),
      offset: rules.offsetX,
      canFlip: can(XdgPositionerConstraintAdjustment.FlipX),
      canSlide: can(XdgPositionerConstraintAdjustment.SlideX),
      canResize: can(XdgPositionerConstraintAdjustment.ResizeX),
    },
    area && { start: area.x, size: area.width },
  )
  const y = placeOnAxis(
    {
      size: rules.height,
      anchorSpan: { start: anchorRect.y, size: anchorRect.height },
      anchor: sideOf(anchor, TOP, BOTTOM),
      gravity: sideOf(gravity, TOP, BOTTOM),
      offset: rules.offsetY,
      canFlip: can(XdgPositionerConstraintAdjustment.FlipY),
      canSlide: can(XdgPositionerConstraintAdjustment.SlideY),
      canResize: can(XdgPositionerConstraintAdjustment.ResizeY),
    },
    area && { start: area.y, size: area.height },
  )
  return { x: x.start, y: y.start, width: x.size, height: y.size }
}
