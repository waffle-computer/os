import { WindowStateFlag, type WindowRect, type WindowStateFlagValue } from '../contract'
import { DestinationKind, Direction, WmCommandKind, type Drop } from './commands'
import type { OutputView, WindowView } from './frame'
import { computeWorkArea, LayoutConst, nearestTo, type Point } from './geometry'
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

/** Center a column in the usable area, stopping at the strip's padded ends. */
function columnOffset(rect: WindowRect, work: WindowRect, maxScroll: number): number {
  const center = rect.x - work.x - Math.round((work.width - rect.width) / 2)
  return Math.min(Math.max(0, center), maxScroll)
}

export interface ScrollableOutput extends OutputView {
  readonly activeId: string
  readonly scrollLeft: number
  readonly stripWidth: number
}

/** Only the desktop scrolling policy supplies offsets. A filled window owns the viewport. */
export function canPan(output: OutputView): output is ScrollableOutput {
  return (
    output.scrollLeft !== null &&
    output.stripWidth !== null &&
    output.stripWidth > output.viewport.width &&
    output.activeId !== null &&
    output.windowIds.length > 1 &&
    !output.scrollPinned
  )
}

/** Which column would focus put closest to this offset? A short stroke can ask for one step. */
export function columnAtScroll(
  output: ScrollableOutput,
  windows: ReadonlyMap<string, WindowView>,
  left: number,
  advance: boolean,
): string {
  const { activeId, scrollLeft, stripWidth, viewport, windowIds } = output
  const work = computeWorkArea(viewport)
  const maxScroll = stripWidth - viewport.width
  let nearest = activeId
  let distance = Math.abs(left - scrollLeft)
  for (const id of windowIds) {
    const rect = windows.get(id)!.rect
    const away = Math.abs(left - columnOffset(rect, work, maxScroll))
    if (away >= distance) continue
    nearest = id
    distance = away
  }
  if (nearest !== activeId || !advance) return nearest
  const next = windowIds.indexOf(activeId) + Math.sign(left - scrollLeft)
  return windowIds[next] ?? activeId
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

  for (const id of windowIds) {
    const frac = widthFractions.get(id) ?? DEFAULT_SCROLL_FRACTION
    const width = columnWidth(workArea, frac)
    const rect: WindowRect = { x: cursorX, y: workArea.y + pad, width, height: colHeight }
    rects.set(id, rect)
    cursorX += width + gap
  }

  const totalWidth = Math.max(workArea.width, cursorX - workArea.x - gap + pad)
  const maxScroll = Math.max(0, totalWidth - workArea.width)
  const focused = focusedId === null ? undefined : rects.get(focusedId)
  return {
    rects,
    totalWidth,
    maxScroll,
    scrollLeftForFocus: focused ? columnOffset(focused, workArea, maxScroll) : 0,
  }
}

/** How wide the bar is that shows the gap a column would go to. */
const HINT_WIDTH_PX = 6

/**
 * What letting the column `id` go at `pointer` does: it goes to the nearer side of the column
 * there. For one right beside its own place that is always the far side, as the near one would
 * change nothing. `columns` are in strip order.
 */
export function columnDrop(
  columns: ReadonlyMap<string, WindowRect>,
  id: string,
  pointer: Point,
): Drop | null {
  const ids = Array.from(columns.keys())
  const aimed = nearestTo(columns, pointer)
  if (aimed === id) return null
  const rect = columns.get(aimed)!
  const apart = ids.indexOf(aimed) - ids.indexOf(id)
  const before = Math.abs(apart) === 1 ? apart < 0 : pointer.x < rect.x + rect.width / 2
  const gap = before
    ? rect.x - LayoutConst.DesktopGapPx / 2
    : rect.x + rect.width + LayoutConst.DesktopGapPx / 2
  const side = before ? Direction.Left : Direction.Right
  return {
    command: {
      kind: WmCommandKind.Place,
      id,
      to: { kind: DestinationKind.Beside, windowId: aimed, side },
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
