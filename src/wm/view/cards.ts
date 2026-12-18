import type { WindowRect } from '../contract'
import {
  rubberband,
  rubberClamp,
  SwipeConst,
  unrubberband,
  unrubberClamp,
  type SwipeRelease,
} from '../sensors/swipe'

/**
 * Where the phone's app cards are drawn. Every window fills the same app rect, so a card is that
 * rect scaled about its centre and moved along one horizontal strip: the windows in the engine's
 * order, then the `+ Term` card. One pose describes the whole strip, from the app (progress 0, the
 * centred card fills the screen) to the overview (progress 1).
 */
export const CardConst = {
  /** Cards in the overview are drawn at this share of the app's size. */
  Scale: 0.6,
  /** …and at this share while one is held to rearrange them: a phone shows three whole cards. */
  RearrangeScale: 0.3,
  /** The card a finger holds is drawn this much larger than the others. */
  HeldGrowth: 0.1,
  GapPx: 16,
  /** A card's title sits this far above it… */
  TitleGapPx: 8,
  /** …in a line this tall. */
  TitleHeightPx: 18,
} as const

/** On everything that draws one card: it is held, or landing, above the others. */
export const RAISED = 'data-wm-raised'

export interface StripPose {
  /** 0 draws the app, 1 the overview. */
  readonly progress: number
  /** 0 draws the overview's cards at their own size, 1 zoomed out to rearrange them. */
  readonly zoom: number
  /** The card slot centred on screen; fractional between cards. */
  readonly slot: number
  /** How far the strip is lifted (negative is up), in px. */
  readonly y: number
}

export interface CardPlacement {
  /** The card's centre relative to the app rect's centre, in px. */
  readonly x: number
  readonly y: number
  readonly scale: number
}

/** How one card is drawn apart from its place in the strip. */
export interface CardAway {
  /** How far to the right of its slot, in slots. */
  readonly aside: number
  /** How far off the strip (negative is up), in px. */
  readonly lift: number
  /** From 0, in the strip, to 1, held above it. */
  readonly raise: number
}

const IN_PLACE: CardAway = { aside: 0, lift: 0, raise: 0 }

/** How far a strip pose is zoomed out of the app. */
export type StripZoom = Pick<StripPose, 'progress' | 'zoom'>

/**
 * A spring carrying a fast flick may overshoot past either end; the cards stop at the sizes there,
 * so they never invert or grow past the screen.
 */
function drawnShare(value: number): number {
  return Math.min(1, Math.max(0, value))
}

export function cardScale({ progress, zoom }: StripZoom): number {
  const { Scale, RearrangeScale } = CardConst
  const overview = Scale - drawnShare(zoom) * (Scale - RearrangeScale)
  return 1 - drawnShare(progress) * (1 - overview)
}

/** The size of a card raised by `raise`, as a share of the others'. */
export function raisedScale(raise: number): number {
  return 1 + raise * CardConst.HeldGrowth
}

/** The distance between neighbouring card centres. */
export function cardPitch(width: number, zoom: StripZoom): number {
  return width * cardScale(zoom) + CardConst.GapPx
}

/** Where the card in `slot` is drawn for `pose`. */
export function placeCard(
  app: WindowRect,
  pose: StripPose,
  slot: number,
  { aside, lift, raise }: CardAway = IN_PLACE,
): CardPlacement {
  return {
    x: (slot + aside - pose.slot) * cardPitch(app.width, pose),
    y: pose.y + lift,
    scale: cardScale(pose) * raisedScale(raise),
  }
}

export function isIdentity(card: CardPlacement): boolean {
  return card.x === 0 && card.y === 0 && card.scale === 1
}

/**
 * Whether any of `card`, or the gap beside it, is on screen. Beside the app at rest no card is, and
 * a neighbour's is from the first pixel the strip moves toward it.
 */
export function cardInView(app: WindowRect, card: CardPlacement): boolean {
  return Math.abs(card.x) < (app.width * (1 + card.scale)) / 2 + CardConst.GapPx
}

/**
 * The `transform` that draws an element laid out on the app rect at `card`, with the card's
 * scale in the `scale` property (both about the element's centre, so the translation is divided
 * by the scale it is applied under).
 */
export function cardTransform(card: CardPlacement): string {
  return `translate(${card.x / card.scale}px, ${card.y / card.scale}px)`
}

/** Where a card's title is drawn: unscaled, centred above the card, relative to the app rect. */
export function titleOffset(app: WindowRect, card: CardPlacement): { x: number; y: number } {
  const top = (app.height * (1 - card.scale)) / 2 + card.y
  return { x: card.x, y: top - CardConst.TitleGapPx - CardConst.TitleHeightPx }
}

/** How far up the handle travels until the cards reach overview size: the overview threshold. */
export function handleTravel(app: WindowRect): number {
  return app.height * SwipeConst.OverviewFraction
}

/**
 * The strip pose for a handle drag at (`x`, `y`) px from where the app in slot `from` rests.
 * Dragging up shrinks the cards with their bottom edge under the finger until they reach overview
 * size, then rubberbands. Dragging sideways brings in the app beside it, as far as that app, and
 * rubberbands past it and past either end of the strip (`last` is its last app's slot).
 */
export function handlePose(
  x: number,
  y: number,
  app: WindowRect,
  from: number,
  last: number,
): StripPose {
  const travel = handleTravel(app)
  const up = Math.min(Math.max(0, -y), travel)
  const progress = up / travel
  const bottom = -up + (progress * (1 - CardConst.Scale) * app.height) / 2
  const beyond = y > 0 ? y : y + up
  const pitch = cardPitch(app.width, { progress, zoom: 0 })
  const { left, right } = handleReach(pitch, from, last)
  const offset = rubberClamp(x, -right, left, app.width)
  const slot = from - offset / pitch
  return { progress, zoom: 0, slot, y: bottom + rubberband(beyond, app.height) }
}

/** How far (px) a handle drag from slot `from` goes each way before it rubberbands. */
function handleReach(pitch: number, from: number, last: number): { left: number; right: number } {
  return { left: Math.min(from, 1) * pitch, right: Math.min(last - from, 1) * pitch }
}

/**
 * Where a handle drag from slot `from` would be for `pose`: the inverse of `handlePose`, apart from
 * the rubberband past overview size, which opens the overview when it is let go.
 */
export function handleOrigin(
  pose: StripPose,
  app: WindowRect,
  from: number,
  last: number,
): { x: number; y: number } {
  const pitch = cardPitch(app.width, pose)
  const { left, right } = handleReach(pitch, from, last)
  const up = drawnShare(pose.progress) * handleTravel(app)
  return {
    x: unrubberClamp((from - pose.slot) * pitch, -right, left, app.width),
    y: pose.y > 0 ? unrubberband(pose.y, app.height) : -up,
  }
}

/** The strip's velocity (per ms) for a handle released with `release` (travel from rest). */
export function handleVelocity(
  release: SwipeRelease,
  app: WindowRect,
  zoom: StripZoom,
): { progress: number; slot: number; y: number } {
  const travel = handleTravel(app)
  const shrinking = release.dy < 0 && -release.dy < travel
  const progressSpeed = shrinking ? -release.velocity.y / travel : 0
  return {
    progress: progressSpeed,
    slot: -release.velocity.x / cardPitch(app.width, zoom),
    y: release.velocity.y + (progressSpeed * (1 - CardConst.Scale) * app.height) / 2,
  }
}
