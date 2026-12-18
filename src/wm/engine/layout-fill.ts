import { DEFAULT_CONSTRAINTS, type WindowConstraints, type WindowRect } from '../contract'
import { LayoutConst, type Size } from './geometry'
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

/** The client's share of `rect`: everything below the title bar, or all of it when borderless. */
export function contentSize(rect: WindowRect, borderless: boolean): Size {
  const chrome = borderless ? 0 : LayoutConst.TitleBarHeightPx
  return { width: rect.width, height: Math.max(1, rect.height - chrome) }
}

/** The limits on a window's frame, given its client's limits on its own content (0: none). */
export function frameConstraints(content: WindowConstraints): WindowConstraints {
  const { minWidth, minHeight, maxWidth, maxHeight } = content
  const chrome = LayoutConst.TitleBarHeightPx
  return {
    minWidth: minWidth || DEFAULT_CONSTRAINTS.minWidth,
    minHeight: minHeight ? minHeight + chrome : DEFAULT_CONSTRAINTS.minHeight,
    maxWidth,
    maxHeight: maxHeight ? maxHeight + chrome : DEFAULT_CONSTRAINTS.maxHeight,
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
    configure: contentSize(area, borderless),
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
