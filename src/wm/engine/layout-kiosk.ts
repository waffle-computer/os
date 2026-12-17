import { WindowStateFlag, type WindowStateFlagValue } from '../contract'
import {
  Presentation,
  WindowFill,
  type OutputPolicyInput,
  type Placement,
  type PolicyResult,
} from './model'

const ACTIVE_Z = 2
const INACTIVE_Z = 1
/** A presented client fills the stage, so it is told it is maximized. */
const KIOSK_STATES: readonly WindowStateFlagValue[] = [WindowStateFlag.Maximized]

/**
 * Console mode (Cage-style): `/dev/console` is the base layer, not a window. While a client is
 * presented (`activeId`), it covers the stage without decorations and every other window is
 * hidden; while the console is in front (`activeId === null`) every window is hidden.
 */
export function solveKiosk(input: OutputPolicyInput, activeId: string | null): PolicyResult {
  const { work } = input
  const placements = new Map<string, Placement>()
  for (const win of input.windows) {
    const visible = win.id === activeId
    placements.set(win.id, {
      rect: work,
      zIndex: visible ? ACTIVE_Z : INACTIVE_Z,
      visible,
      borderless: true,
      configure: { width: work.width, height: work.height },
      baseStates: KIOSK_STATES,
      fill: WindowFill.None,
    })
  }
  return {
    placements,
    presentation: Presentation.Windows,
    tabBarVisible: false,
    activeId,
    scrollLeft: null,
    stripWidth: null,
  }
}

/** The console takes slot 0 of the kiosk focus cycle; windows follow in open order. */
const CONSOLE_SLOT = 0

/**
 * The next kiosk target from `current` (`null` for the console) over `[console, ...windowIds]`
 * in open order, so repeated steps visit every target instead of alternating between two.
 * Returns `null` for the console.
 */
export function kioskCycle(
  windowIds: readonly string[],
  current: string | null,
  delta: -1 | 1,
): string | null {
  const slots = windowIds.length + 1
  const index = current === null ? CONSOLE_SLOT : windowIds.indexOf(current) + 1
  const next = (index + delta + slots) % slots
  if (next === CONSOLE_SLOT) return null
  return windowIds[next - 1] ?? null
}
