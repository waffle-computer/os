import { DEFAULT_CONSTRAINTS, type WindowConstraints, type WindowRect } from '../contract'
import type { Size } from './geometry'
import {
  WindowFill,
  type OutputPolicyInput,
  type Placement,
  type WindowFillValue,
  type WmWindow,
} from './model'

/** Fullscreen wins over maximized: it also drops the title bar. */
export function requestedFill(win: Pick<WmWindow, 'requested'>): WindowFillValue {
  if (win.requested.fullscreen) return WindowFill.Fullscreen
  if (win.requested.maximized) return WindowFill.Maximized
  return WindowFill.None
}

/** A tile can be shorter than its title. Leave the last pixel to the client. */
export function titleHeight(frame: Size, titleBarHeightPx: number): number {
  return Math.min(titleBarHeightPx, Math.max(0, frame.height - 1))
}

export function contentSize(frame: Size, titleBarHeightPx: number): Size {
  return { width: frame.width, height: frame.height - titleHeight(frame, titleBarHeightPx) }
}

export function frameHeight(contentHeight: number, titleBarHeightPx: number): number {
  return contentHeight + titleBarHeightPx
}

/** Client limits are in content pixels. Omission keeps the previous limit, zero clears it. */
export function frameConstraints(
  content: Partial<WindowConstraints>,
  titleBarHeightPx: number,
  previous: WindowConstraints = DEFAULT_CONSTRAINTS,
): WindowConstraints {
  const { minWidth, minHeight, maxWidth, maxHeight } = content
  function height(value: number | undefined, current: number, fallback: number): number {
    if (value === undefined) return current
    return value ? frameHeight(value, titleBarHeightPx) : fallback
  }
  return {
    minWidth: (minWidth ?? previous.minWidth) || DEFAULT_CONSTRAINTS.minWidth,
    // A floating frame must reserve the full title even when the client has no minimum.
    minHeight: Math.max(
      frameHeight(1, titleBarHeightPx),
      height(minHeight, previous.minHeight, DEFAULT_CONSTRAINTS.minHeight),
    ),
    maxWidth: maxWidth ?? previous.maxWidth,
    maxHeight: height(maxHeight, previous.maxHeight, DEFAULT_CONSTRAINTS.maxHeight),
  }
}

/** A window filling `area`: fullscreen without its title bar, maximized with it. */
export function fillPlacement(fill: WindowFillValue, area: WindowRect, zIndex: number): Placement {
  const borderless = fill === WindowFill.Fullscreen
  return {
    rect: area,
    zIndex,
    visible: true,
    borderless,
    baseStates: [],
    fill,
  }
}

/**
 * Tiling and Scrolling honor maximize and fullscreen the way Floating does. A filled window
 * covers the work area as the user sees it (`scrollLeft` into a scrolled strip) above the tiles,
 * and the front window stacks above everything, since every window raises on focus and stays
 * raised while a layer holds keyboard focus. With no filled window the tiles are left exactly as
 * the layout placed them.
 */
export function overlayFills(
  input: OutputPolicyInput,
  placements: Map<string, Placement>,
  scrollLeft: number,
): void {
  if (input.windows.every((win) => requestedFill(win) === WindowFill.None)) return
  const count = input.windows.length
  const area = { ...input.work, x: input.work.x + scrollLeft }
  for (let i = 0; i < count; i++) {
    const win = input.windows[i]!
    const placement = placements.get(win.id)
    if (!placement) continue
    const fill = requestedFill(win)
    const raised = win.id === input.frontId
    if (fill !== WindowFill.None) {
      placements.set(win.id, fillPlacement(fill, area, raised ? count * 2 + 1 : count + i + 1))
      continue
    }
    if (raised) placements.set(win.id, { ...placement, zIndex: count * 2 + 1 })
  }
}
