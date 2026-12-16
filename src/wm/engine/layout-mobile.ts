import {
  WindowKind,
  WindowStateFlag,
  type ViewportMetrics,
  type WindowRect,
  type WindowStateFlagValue,
} from '../contract'
import { computeWorkArea, LayoutConst } from './geometry'
import { Presentation, type OutputPolicyInput, type Placement, type PolicyResult } from './model'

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

/** Today's phone presentation: the focused window fills the stage above a window tab bar. */
export function solveTabBar(input: OutputPolicyInput): PolicyResult {
  const ids = input.windows.map((w) => w.id)
  const mobile = computeMobileLayout(ids, input.focusedId, input.viewport)
  const sole = input.windows.length === 1
  const placements = new Map<string, Placement>()
  for (const win of input.windows) {
    const visible = win.id === mobile.activeId
    const borderless = sole && win.kind === WindowKind.Terminal
    const chrome = borderless ? 0 : LayoutConst.TitleBarHeightPx
    placements.set(win.id, {
      rect: mobile.contentRect,
      zIndex: visible ? ACTIVE_Z : INACTIVE_Z,
      visible,
      borderless,
      configure: {
        width: mobile.contentRect.width,
        height: Math.max(1, mobile.contentRect.height - chrome),
      },
      baseStates: TAB_BAR_STATES,
    })
  }
  return {
    placements,
    presentation: Presentation.TabBar,
    tabBarVisible: ids.length > 1,
    activeId: mobile.activeId,
    scrollLeft: null,
  }
}

/** A lone terminal in the floating layout fills the stage without chrome on every form factor. */
export function solveSoleTerminal(input: OutputPolicyInput): PolicyResult {
  const win = input.windows[0]!
  return {
    placements: new Map([
      [
        win.id,
        {
          rect: input.work,
          zIndex: 1,
          visible: true,
          borderless: true,
          configure: { width: input.work.width, height: input.work.height },
          baseStates: [],
        },
      ],
    ]),
    presentation: Presentation.Windows,
    tabBarVisible: false,
    activeId: win.id,
    scrollLeft: null,
  }
}
