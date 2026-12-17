import { WindowStateFlag, type WindowRect, type WindowStateFlagValue } from '../contract'
import { LayoutConst } from './geometry'
import {
  InteractionKind,
  Presentation,
  WindowFill,
  type OutputPolicyInput,
  type Placement,
  type PolicyResult,
} from './model'

/** A presented app fills the app area, so it is told it is maximized. */
const SINGLE_STATES: readonly WindowStateFlagValue[] = [WindowStateFlag.Maximized]

/** A handle swipe draws the front app and the one it can switch to. */
const SWIPE_DRAWN = 2

/** The work area above the home handle. */
export function singleAppRect(work: WindowRect): WindowRect {
  return { ...work, height: Math.max(1, work.height - LayoutConst.HomeHandlePx) }
}

/** How many windows, most recent first, are drawn. */
function drawnCount(input: OutputPolicyInput): number {
  if (input.overview) return input.recentIds.length
  const { interaction } = input
  const swiping =
    interaction?.kind === InteractionKind.Swipe && input.recentIds.includes(interaction.windowId)
  return swiping ? SWIPE_DRAWN : 1
}

/**
 * Desktop mode on a phone: the front window fills the app area without decorations and the rest
 * wait behind it, hidden but sized, so terminal grids and canvases never collapse. A handle swipe
 * also draws the app it can switch to, and the overview draws every window as a card. Maximize
 * and full screen change nothing, since every window already fills the phone.
 */
export function solveSingle(input: OutputPolicyInput): PolicyResult {
  const app = singleAppRect(input.work)
  const drawn = drawnCount(input)
  const count = input.recentIds.length
  const ranks = new Map(Array.from(input.recentIds, (id, rank) => [id, rank]))
  const placements = new Map<string, Placement>()
  for (const win of input.windows) {
    const rank = ranks.get(win.id) ?? count
    placements.set(win.id, {
      rect: app,
      zIndex: count - rank,
      visible: rank < drawn,
      borderless: true,
      configure: { width: app.width, height: app.height },
      baseStates: SINGLE_STATES,
      fill: WindowFill.None,
    })
  }
  return {
    placements,
    presentation: Presentation.Single,
    appRect: app,
    activeId: input.recentIds[0] ?? null,
    scrollLeft: null,
    stripWidth: null,
  }
}
