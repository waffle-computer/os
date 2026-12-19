import { WindowStateFlag, type WindowRect, type WindowStateFlagValue } from '../contract'
import { DestinationKind, Direction, type Drop } from './commands'
import { LayoutConst } from './geometry'
import { overlayFills } from './layout-fill'
import {
  Presentation,
  WindowFill,
  type OutputPolicyInput,
  type Placement,
  type PolicyResult,
} from './model'

export const SCROLL_WIDTH_PRESETS = [0.35, 0.5, 0.67, 1] as const

/** Every new column starts at half the usable width. */
export const DEFAULT_SCROLL_FRACTION = SCROLL_WIDTH_PRESETS[1]

const MIN_COLUMN_HEIGHT = 120
const MIN_USABLE_WIDTH = 200
const MIN_COLUMN_WIDTH = 240

/** The width of a column that has `fraction` of `workArea`. */
function columnWidth(workArea: WindowRect, fraction: number): number {
  const usable = Math.max(MIN_USABLE_WIDTH, workArea.width - LayoutConst.DesktopPaddingPx * 2)
  return Math.max(MIN_COLUMN_WIDTH, Math.round(usable * fraction))
}

/**
 * The next preset that makes a column at `fraction` wider (`delta` 1) or narrower, or `null` when
 * none does. On a narrow desktop several presets are as wide as the least a column can be.
 */
export function nextScrollFraction(
  fraction: number,
  delta: -1 | 1,
  workArea: WindowRect,
): number | null {
  const width = columnWidth(workArea, fraction)
  const next =
    delta > 0
      ? SCROLL_WIDTH_PRESETS.find((preset) => columnWidth(workArea, preset) > width)
      : SCROLL_WIDTH_PRESETS.findLast((preset) => columnWidth(workArea, preset) < width)
  return next ?? null
}

const SCROLLING_STATES: readonly WindowStateFlagValue[] = [
  WindowStateFlag.TiledTop,
  WindowStateFlag.TiledBottom,
]

export interface ScrollingLayoutResult {
  readonly rects: ReadonlyMap<string, WindowRect>
  readonly totalWidth: number
  readonly maxScroll: number
  readonly scrollLeftForFocus: number
}

export function computeScrollingColumns(
  windowIds: readonly string[],
  focusedId: string | null,
  workArea: WindowRect,
  widthFractions: ReadonlyMap<string, number>,
  gap: number = LayoutConst.DesktopGapPx,
): ScrollingLayoutResult {
  const rects = new Map<string, WindowRect>()
  const pad = LayoutConst.DesktopPaddingPx
  const colHeight = Math.max(MIN_COLUMN_HEIGHT, workArea.height - pad * 2)
  let cursorX = workArea.x + pad
  let scrollLeftForFocus = 0

  for (const id of windowIds) {
    const frac = widthFractions.get(id) ?? DEFAULT_SCROLL_FRACTION
    const width = columnWidth(workArea, frac)
    const rect: WindowRect = { x: cursorX, y: workArea.y + pad, width, height: colHeight }
    rects.set(id, rect)
    if (id === focusedId) {
      const centerTarget = cursorX - workArea.x - Math.round((workArea.width - width) / 2)
      scrollLeftForFocus = Math.max(0, centerTarget)
    }
    cursorX += width + gap
  }

  const totalWidth = Math.max(workArea.width, cursorX - workArea.x - gap + pad)
  const maxScroll = Math.max(0, totalWidth - workArea.width)
  return {
    rects,
    totalWidth,
    maxScroll,
    scrollLeftForFocus: Math.min(scrollLeftForFocus, maxScroll),
  }
}

/** How wide the bar is that shows the gap a column would go to. */
const HINT_WIDTH_PX = 6

/** How far `x` is from a column. */
function distanceTo({ x: left, width }: WindowRect, x: number): number {
  return Math.max(left - x, x - left - width, 0)
}

/**
 * What letting the column `held` go at `x` along the strip does: it goes to the nearer side of the
 * column there. For one right beside its own place that is always the far side, as the near one
 * would change nothing. `columns` are in strip order.
 */
export function columnDrop(
  columns: ReadonlyMap<string, WindowRect>,
  held: string,
  x: number,
): Drop | null {
  const ids = Array.from(columns.keys())
  const away = (id: string) => distanceTo(columns.get(id)!, x)
  const aimed = ids.reduce((best, id) => (away(id) < away(best) ? id : best))
  if (aimed === held) return null
  const rect = columns.get(aimed)!
  const apart = ids.indexOf(aimed) - ids.indexOf(held)
  const before = Math.abs(apart) === 1 ? apart < 0 : x < rect.x + rect.width / 2
  const gap = before
    ? rect.x - LayoutConst.DesktopGapPx / 2
    : rect.x + rect.width + LayoutConst.DesktopGapPx / 2
  return {
    to: {
      kind: DestinationKind.Beside,
      windowId: aimed,
      side: before ? Direction.Left : Direction.Right,
    },
    hint: { x: gap - HINT_WIDTH_PX / 2, y: rect.y, width: HINT_WIDTH_PX, height: rect.height },
  }
}

export function solveScrolling(
  input: OutputPolicyInput,
  fractions: ReadonlyMap<string, number>,
): PolicyResult {
  const ids = input.windows.map((w) => w.id)
  const layout = computeScrollingColumns(ids, input.frontId, input.work, fractions)
  const placements = new Map<string, Placement>()
  for (let i = 0; i < ids.length; i++) {
    const rect = layout.rects.get(ids[i]!)!
    placements.set(ids[i]!, {
      rect,
      zIndex: i + 1,
      visible: true,
      borderless: false,
      configure: {
        width: rect.width,
        height: Math.max(1, rect.height - LayoutConst.TitleBarHeightPx),
      },
      baseStates: SCROLLING_STATES,
      fill: WindowFill.None,
    })
  }
  overlayFills(input, placements, layout.scrollLeftForFocus)
  return {
    placements,
    presentation: Presentation.Windows,
    appRect: null,
    activeId: input.frontId,
    scrollLeft: layout.scrollLeftForFocus,
    stripWidth: input.viewport.width + layout.maxScroll,
  }
}
