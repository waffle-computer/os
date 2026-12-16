import {
  WindowStateFlag,
  type ViewportMetrics,
  type WindowRect,
  type WindowStateFlagValue,
} from '../contract'
import { computeWorkArea, LayoutConst } from './geometry'
import { fillPlacement, requestedFill } from './layout-fill'
import {
  Presentation,
  WindowFill,
  type OutputPolicyInput,
  type Placement,
  type PolicyResult,
} from './model'

const ACTIVE_Z = 2
const INACTIVE_Z = 1
const TAB_BAR_MAX_FRACTION = 4
const TAB_BAR_STATES: readonly WindowStateFlagValue[] = [WindowStateFlag.Maximized]

export interface MobileLayoutResult {
  readonly activeId: string | null
  readonly contentRect: WindowRect
  readonly switcherRect: WindowRect
}

export function computeMobileLayout(
  windowIds: readonly string[],
  focusedId: string | null,
  viewport: ViewportMetrics,
): MobileLayoutResult {
  const work = computeWorkArea(viewport)
  const showBar = windowIds.length > 1
  const barH = showBar
    ? Math.min(LayoutConst.MobileBarHeightPx, Math.floor(work.height / TAB_BAR_MAX_FRACTION))
    : 0
  const fallbackId = windowIds.at(-1) ?? null
  const activeId = focusedId && windowIds.includes(focusedId) ? focusedId : fallbackId
  return {
    activeId,
    contentRect: {
      x: work.x,
      y: work.y,
      width: work.width,
      height: Math.max(1, work.height - barH),
    },
    switcherRect: {
      x: work.x,
      y: work.y + Math.max(1, work.height - barH),
      width: work.width,
      height: barH,
    },
  }
}

/**
 * Today's phone presentation: the front window fills the stage above a window tab bar. Every
 * window is already as large as the stage allows, so only fullscreen changes anything: the
 * active window then covers the tab bar's row too, without decorations.
 */
export function solveTabBar(input: OutputPolicyInput): PolicyResult {
  const ids = input.windows.map((w) => w.id)
  const mobile = computeMobileLayout(ids, input.frontId, input.viewport)
  const placements = new Map<string, Placement>()
  let fullscreen = false
  for (const win of input.windows) {
    const visible = win.id === mobile.activeId
    if (visible && requestedFill(win) === WindowFill.Fullscreen) {
      fullscreen = true
      placements.set(win.id, fillPlacement(WindowFill.Fullscreen, input.work, ACTIVE_Z))
      continue
    }
    placements.set(win.id, {
      rect: mobile.contentRect,
      zIndex: visible ? ACTIVE_Z : INACTIVE_Z,
      visible,
      borderless: false,
      configure: {
        width: mobile.contentRect.width,
        height: Math.max(1, mobile.contentRect.height - LayoutConst.TitleBarHeightPx),
      },
      baseStates: TAB_BAR_STATES,
      fill: WindowFill.None,
    })
  }
  return {
    placements,
    presentation: Presentation.TabBar,
    tabBarVisible: ids.length > 1 && !fullscreen,
    activeId: mobile.activeId,
    scrollLeft: null,
    stripWidth: null,
  }
}
