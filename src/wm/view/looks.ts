import { CardLook, type CardLookValue } from '../contract'
import { SwipeConst } from '../sensors/swipe'

/** The cards to the left of the middle one, tucked away behind each other. */
export interface Tuck {
  /** How much of the first card's left edge shows, and of each one behind it. */
  readonly firstPx: number
  readonly nextPx: number
  /** How much smaller a card gets deep in the stack, and how soon, per card. */
  readonly shrink: number
  readonly shrinkRate: number
  /** How dark it gets there, and how soon. */
  readonly dim: number
  readonly dimRate: number
}

/** What tells one look of the picker from another: they are all drawn by the same `CardLayout`. */
export interface LookSpec {
  /**
   * The room on either side of the middle card, where its neighbours show. The browser keeps the
   * first `SwipeConst.EdgeGuardPx` of it, so they have to show well past that to be held or flicked.
   */
  readonly sidePx: number
  /** From one card to the next; below 0 each lies over the one to its left. */
  readonly gapPx: number
  readonly tuck: Tuck | null
}

export const LOOKS: Readonly<Record<CardLookValue, LookSpec>> = {
  [CardLook.Stacked]: {
    sidePx: 35,
    gapPx: -8,
    tuck: { firstPx: 23, nextPx: 12, shrink: 0.07, shrinkRate: 0.7, dim: 0.45, dimRate: 0.9 },
  },
  [CardLook.SideBySide]: { sidePx: 38, gapPx: 8, tuck: null },
  [CardLook.Overlap]: { sidePx: 32, gapPx: -22, tuck: null },
}

/** Refit the override after every size change. A shallower pitch reverses the tucked edges. */
export function fittedPitch(spec: LookSpec, width: number, card: number, gapPx?: number): number {
  const preset = card + spec.gapPx
  if (gapPx === undefined || !Number.isFinite(gapPx)) return preset
  const pitch = card + gapPx
  if (spec.tuck && pitch < spec.tuck.nextPx) return preset
  // Keep a whole CSS pixel between the guard and the next overlapping card.
  const outsideGuard = (width - card) / 2 - gapPx - SwipeConst.EdgeGuardPx
  const exposed = Math.min(outsideGuard, card, pitch)
  return exposed >= 1 ? pitch : preset
}

/** Where a look draws a card `d` places right of the middle, in the picker at rest. */
export interface LookPlace {
  /** The card's centre from the middle of the screen, in px. */
  readonly x: number
  /** Its size, as a share of the middle card's. */
  readonly size: number
  /** How deep in the stack it is: 0 in the open, 1 for the first card tucked away. */
  readonly depth: number
}

/** A value that goes from 0 towards 1, the faster the higher its `rate`. */
function approach(rate: number, depth: number): number {
  return 1 - Math.exp(-rate * depth)
}

/**
 * Where a card `card` px wide is drawn `d` places right of the middle, with `pitch` px between
 * places in the open. A card on the right follows the finger one to one. In a stack, one on the
 * left sets off at the same speed and slows as it tucks in, so nothing jerks as it crosses the
 * middle. What shows of a tucked card is its left edge, so those are what is spaced: a smaller
 * card's edge is further in.
 */
export function lookPlace(tuck: Tuck | null, d: number, card: number, pitch: number): LookPlace {
  if (!tuck || d >= 0) return { x: d * pitch, size: 1, depth: 0 }
  const depth = -d
  const size = 1 - tuck.shrink * approach(tuck.shrinkRate, depth)
  const extra = tuck.firstPx - tuck.nextPx
  const edge = extra * approach((pitch - tuck.nextPx) / extra, depth) + tuck.nextPx * depth
  return { x: -edge - (card * (1 - size)) / 2, size, depth }
}

/** How dark a card `depth` deep in the stack is drawn, from 0 to 1. */
export function dimmed(tuck: Tuck | null, depth: number): number {
  return tuck ? tuck.dim * approach(tuck.dimRate, depth) : 0
}
