import type { WindowRect } from '../contract'
import {
  rubberband,
  rubberClamp,
  SwipeConst,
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
  GapPx: 16,
  /** A card's title sits this far above it… */
  TitleGapPx: 8,
  /** …in a line this tall. */
  TitleHeightPx: 18,
} as const

export interface StripPose {
  /** 0 draws the app, 1 the overview. */
  readonly progress: number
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

export const IDENTITY_CARD: CardPlacement = { x: 0, y: 0, scale: 1 }

/**
 * A spring carrying a fast flick may overshoot progress past either end; the cards stop at the
 * app's size and the overview's, so they never invert or grow past the screen.
 */
function drawnProgress(progress: number): number {
  return Math.min(1, Math.max(0, progress))
}

export function cardScale(progress: number): number {
  return 1 - drawnProgress(progress) * (1 - CardConst.Scale)
}

/** The distance between neighbouring card centres. */
export function cardPitch(width: number, progress: number): number {
  return width * cardScale(progress) + CardConst.GapPx
}

/** Where the card in `slot` is drawn for `pose`, lifted by `lift` px. */
export function placeCard(
  app: WindowRect,
  pose: StripPose,
  slot: number,
  lift: number = 0,
): CardPlacement {
  return {
    x: (slot - pose.slot) * cardPitch(app.width, pose.progress),
    y: pose.y + lift,
    scale: cardScale(pose.progress),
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
  const pitch = cardPitch(app.width, progress)
  const { left, right } = handleReach(pitch, from, last)
  const offset = rubberClamp(x, -right, left, app.width)
  return { progress, slot: from - offset / pitch, y: bottom + rubberband(beyond, app.height) }
}

/** How far (px) a handle drag from slot `from` goes each way before it rubberbands. */
function handleReach(pitch: number, from: number, last: number): { left: number; right: number } {
  return { left: Math.min(from, 1) * pitch, right: Math.min(last - from, 1) * pitch }
}

/**
 * Where a handle drag from slot `from` would be for `pose`: the inverse of `handlePose`, apart from
 * the rubberband up and down.
 */
export function handleOrigin(
  pose: StripPose,
  app: WindowRect,
  from: number,
  last: number,
): { x: number; y: number } {
  const pitch = cardPitch(app.width, pose.progress)
  const { left, right } = handleReach(pitch, from, last)
  return {
    x: unrubberClamp((from - pose.slot) * pitch, -right, left, app.width),
    y: -drawnProgress(pose.progress) * handleTravel(app),
  }
}

/** The strip's velocity (per ms) for a handle released with `release` (travel from rest). */
export function handleVelocity(
  release: SwipeRelease,
  app: WindowRect,
  progress: number,
): { progress: number; slot: number; y: number } {
  const travel = handleTravel(app)
  const shrinking = release.dy < 0 && -release.dy < travel
  const progressSpeed = shrinking ? -release.velocity.y / travel : 0
  return {
    progress: progressSpeed,
    slot: -release.velocity.x / cardPitch(app.width, progress),
    y: release.velocity.y + (progressSpeed * (1 - CardConst.Scale) * app.height) / 2,
  }
}
