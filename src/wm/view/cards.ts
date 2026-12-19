import type { CardLookValue, WindowRect } from '../contract'
import {
  rubberband,
  rubberClamp,
  unrubberband,
  unrubberClamp,
  type SwipeRelease,
} from '../sensors/swipe'
import { dimmed, fittedPitch, lookPlace, LOOKS, type LookPlace, type LookSpec } from './looks'

export const CardConst = {
  /** Cards are drawn at this share of their full size while one is held to rearrange them. */
  RearrangeScale: 0.5,
  /** The card a finger holds is drawn this much larger than the others. */
  HeldGrowth: 0.06,
  /** Between two apps that fill the screen, and between cards while one is held. */
  GapPx: 16,
  /** A card's title sits this far above it… */
  TitleGapPx: 8,
  /** …in a line this tall. */
  TitleHeightPx: 22,
  /** At a card's left edge its name starts this far in, after the icon… */
  TitleIndentPx: 35,
  /** …and a name is cut short this far before the other edge. */
  TitleMarginPx: 8,
  /** The picker keeps this much of the screen above its cards, for the titles, and below them. */
  AbovePx: 40,
  BelowPx: 20,
  /** Past the picker's size the cards follow the handle with this share of a screen's give. */
  PastPicker: 0.15,
} as const

/** On everything that draws one card: it is held, or landing, above the others. */
export const RAISED = 'data-wm-raised'

export interface StripPose {
  /** 0 draws the app, 1 the picker. */
  readonly progress: number
  /** 0 draws the picker's cards at their own size, 1 zoomed out to rearrange them. */
  readonly zoom: number
  /** How far the picker has come from its last look to this one. */
  readonly morph: number
  /** The card slot centred on screen; fractional between cards. */
  readonly slot: number
  /** How far the strip is lifted (negative is up), in px. */
  readonly y: number
}

/** How far a strip pose is zoomed out of the app. */
export type StripZoom = Pick<StripPose, 'progress' | 'zoom' | 'morph'>

/** The strip under a finger on the home handle. */
export type HandlePose = Pick<StripPose, 'progress' | 'slot' | 'y'>

export interface CardPlacement {
  /** The card's centre relative to the middle of the cards' box, in px. */
  readonly x: number
  readonly y: number
  readonly scale: number
  /** How deep in the stack the card is: 0 in the open. */
  readonly depth: number
  /** How dark it is drawn, from 0 to 1. */
  readonly dim: number
}

/** Where a card's place in the strip is drawn. */
type Spot = Pick<CardPlacement, 'x' | 'scale' | 'depth' | 'dim'>

/** How one card is drawn apart from its place in the strip. */
export interface CardAway {
  /** How far to the right of its slot, in slots. */
  readonly aside: number
  /** How far to the right of that place, in px. */
  readonly pull: number
  /** How far off the strip (negative is up), in px. */
  readonly lift: number
  /** From 0, in the strip, to 1, held above it. */
  readonly raise: number
}

/** The part of a card that is on the screen, from the middle of the cards' box, in px. */
interface Bounds {
  readonly left: number
  readonly right: number
  readonly top: number
  readonly bottom: number
}

/** Edges this close (px) are the same edge, computed two ways. */
const SAME_EDGE_PX = 0.01

/** Whether a card drawn at `over` hides all of one drawn under it. */
function covers(over: Bounds, under: Bounds): boolean {
  return (
    over.left <= under.left + SAME_EDGE_PX &&
    over.right >= under.right - SAME_EDGE_PX &&
    over.top <= under.top + SAME_EDGE_PX &&
    over.bottom >= under.bottom - SAME_EDGE_PX
  )
}

const IN_PLACE: CardAway = { aside: 0, pull: 0, lift: 0, raise: 0 }

/** The value `share` of the way from `from` to `to`. */
export function mix(from: number, to: number, share: number): number {
  return from + (to - from) * share
}

/**
 * A spring carrying a fast flick may overshoot past either end; the cards stop at the sizes there,
 * so they never invert or grow past the screen.
 */
export function drawnShare(value: number): number {
  return Math.min(1, Math.max(0, value))
}

/** One look fitted to a screen. */
class FittedLook {
  readonly spec: LookSpec
  /** The middle card's share of its full size, and the distance to the next one. */
  readonly scale: number
  readonly pitch: number
  readonly #card: number

  constructor(look: CardLookValue, { width, height }: WindowRect, gapPx?: number) {
    this.spec = LOOKS[look]
    const tallest = height - CardConst.AbovePx - CardConst.BelowPx
    this.scale = Math.min(1 - (2 * this.spec.sidePx) / width, tallest / height)
    this.#card = width * this.scale
    this.pitch = fittedPitch(this.spec, width, this.#card, gapPx)
  }

  place(d: number): LookPlace {
    return lookPlace(this.spec.tuck, d, this.#card, this.pitch)
  }
}

/**
 * Where the phone's app cards are drawn. A card is a whole screen: the app, and what is under it
 * down to the bottom, so one leaves the app and lands on it again without a jump. Every card fills
 * the same `box`, scaled about its centre and moved along one horizontal strip: the windows in the
 * engine's order, then the action. One pose describes the whole strip, from the app
 * (progress 0, the centred card fills the screen) to the picker (progress 1), which a look lays out.
 */
export class CardLayout {
  readonly box: WindowRect
  readonly look: CardLookValue
  readonly #to: FittedLook
  /** The look the picker is on its way from. */
  readonly #from: FittedLook

  constructor(box: WindowRect, look: CardLookValue, from: CardLookValue = look, gapPx?: number) {
    this.box = box
    this.look = look
    this.#to = new FittedLook(look, box, gapPx)
    this.#from = from === look ? this.#to : new FittedLook(from, box, gapPx)
  }

  /**
   * Titles start where a stack shows its cards, at their left edge (1), or are centred over them
   * (0); in between they are on their way from the last look's place to this one's.
   */
  titlesAtEdge(morph: number): number {
    return mix(titlesAtEdge(this.#from.spec), titlesAtEdge(this.#to.spec), drawnShare(morph))
  }

  /** The size of the picker's cards at rest, as a share of the app's. */
  get pickerScale(): number {
    return this.#to.scale
  }

  /** The size of a card in the open, as a share of the app's. */
  scale({ progress, zoom, morph }: StripZoom): number {
    const picker = mix(this.#from.scale, this.#to.scale, drawnShare(morph))
    return mix(1, mix(picker, CardConst.RearrangeScale, drawnShare(zoom)), drawnShare(progress))
  }

  /** The distance between neighbouring cards once the strip has zoomed out around a held one. */
  get rearrangePitch(): number {
    return this.box.width * CardConst.RearrangeScale + CardConst.GapPx
  }

  /** How far a card in the open moves as the strip goes one place. */
  pitch({ progress, zoom, morph }: StripZoom): number {
    const picker = mix(this.#from.pitch, this.#to.pitch, drawnShare(morph))
    const app = this.box.width + CardConst.GapPx
    return mix(app, mix(picker, this.rearrangePitch, drawnShare(zoom)), drawnShare(progress))
  }

  /** Where the card in `slot` is drawn for `pose`. */
  place(pose: StripPose, slot: number, away: CardAway = IN_PLACE): CardPlacement {
    const { aside, pull, lift, raise } = away
    const d = slot + aside - pose.slot
    const at = this.#place(pose, d, 1 - drawnShare(raise))
    const picker = drawnShare(pose.progress) * (1 - drawnShare(pose.zoom))
    return {
      x: at.x + pull,
      y: pose.y + picker * this.#restY + lift,
      scale: at.scale * (1 + raise * CardConst.HeldGrowth),
      depth: at.depth,
      dim: at.dim,
    }
  }

  /**
   * Which of `cards`, in strip order, show where they are drawn now. Each lies over the ones to its
   * left, and the `raised` one (an index, or -1) over them all: one that is on the screen hides
   * those that are behind it altogether.
   */
  showing(cards: readonly CardPlacement[], raised: number): readonly boolean[] {
    const bounds = cards.map((card) => (this.#onScreen(card) ? this.#bounds(card) : null))
    const isOver = (over: number, under: number) =>
      under !== raised && (over === raised || over > under)
    return bounds.map((card, at) => {
      if (!card) return false
      return !bounds.some((other, over) => other && isOver(over, at) && covers(other, card))
    })
  }

  /** How far up the handle travels until the cards reach the picker's size: as far as their bottom. */
  get handleTravel(): number {
    return Math.max(1, ((1 - this.#to.scale) * this.box.height) / 2 - this.#restY)
  }

  /**
   * The strip for a handle drag at (`x`, `y`) px from where the app in slot `from` rests. Dragging
   * up shrinks the cards with their bottom edge under the finger until they reach the picker's
   * size, then rubberbands. Dragging sideways brings in the app beside it, as far as that app, and
   * rubberbands past it and past either end of the strip (`last` is its last app's slot).
   */
  handlePose(x: number, y: number, from: number, last: number): HandlePose {
    const up = Math.min(Math.max(0, -y), this.handleTravel)
    const progress = up / this.handleTravel
    const pitch = this.pitch({ progress, zoom: 0, morph: 1 })
    const { left, right } = handleReach(pitch, from, last)
    const slot = from - rubberClamp(x, -right, left, this.box.width) / pitch
    return { progress, slot, y: rubberband(y > 0 ? y : y + up, this.#give) }
  }

  /**
   * Where a handle drag from slot `from` would be for `pose`: the inverse of `handlePose`, apart
   * from the rubberband past the picker's size, which opens the picker when it is let go.
   */
  handleOrigin(pose: StripPose, from: number, last: number): { x: number; y: number } {
    const pitch = this.pitch(pose)
    const { left, right } = handleReach(pitch, from, last)
    const up = drawnShare(pose.progress) * this.handleTravel
    return {
      x: unrubberClamp((from - pose.slot) * pitch, -right, left, this.box.width),
      y: pose.y > 0 ? unrubberband(pose.y, this.#give) : -up,
    }
  }

  /** The strip's velocity (per ms) for a handle released with `release` (travel from rest). */
  handleVelocity(release: SwipeRelease, zoom: StripZoom): HandlePose {
    const shrinking = release.dy < 0 && -release.dy < this.handleTravel
    return {
      progress: shrinking ? -release.velocity.y / this.handleTravel : 0,
      slot: -release.velocity.x / this.pitch(zoom),
      y: shrinking ? 0 : release.velocity.y * CardConst.PastPicker,
    }
  }

  /** The dimension of the rubberband up and down. */
  get #give(): number {
    return this.box.height * CardConst.PastPicker
  }

  /** How far below the middle of the box the picker's cards rest, under their titles. */
  get #restY(): number {
    return (CardConst.AbovePx - CardConst.BelowPx) / 2
  }

  /**
   * A card `d` places right of the middle, `tucked` (0 to 1) into the stack if there is one. The
   * app and the strip zoomed out around a held card are level: a look is only the picker's.
   */
  #place(pose: StripPose, d: number, tucked: number): Spot {
    const progress = drawnShare(pose.progress)
    const zoom = drawnShare(pose.zoom)
    const look = this.#lookPlace(d, drawnShare(pose.morph))
    const share = progress * (1 - zoom) * tucked
    const app = d * (this.box.width + CardConst.GapPx)
    return {
      x: mix(app, mix(look.x, d * this.rearrangePitch, zoom), progress),
      scale: this.scale(pose) * mix(1, look.size, share),
      depth: look.depth * share,
      dim: look.dim * share,
    }
  }

  #lookPlace(d: number, morph: number): LookPlace & { readonly dim: number } {
    const to = this.#to.place(d)
    const dim = dimmed(this.#to.spec.tuck, to.depth)
    if (morph === 1) return { ...to, dim }
    const from = this.#from.place(d)
    return {
      x: mix(from.x, to.x, morph),
      size: mix(from.size, to.size, morph),
      depth: mix(from.depth, to.depth, morph),
      dim: mix(dimmed(this.#from.spec.tuck, from.depth), dim, morph),
    }
  }

  #bounds({ x, y, scale }: CardPlacement): Bounds {
    const middle = this.box.width / 2
    const halfWidth = middle * scale
    const halfHeight = (this.box.height * scale) / 2
    return {
      left: Math.max(x - halfWidth, -middle),
      right: Math.min(x + halfWidth, middle),
      top: y - halfHeight,
      bottom: y + halfHeight,
    }
  }

  /**
   * Whether any of a card, or the gap beside it, is on screen. Beside the app at rest no card is,
   * and a neighbour's is from the first pixel the strip moves toward it.
   */
  #onScreen({ x, scale }: Pick<CardPlacement, 'x' | 'scale'>): boolean {
    return Math.abs(x) < (this.box.width * (1 + scale)) / 2 + CardConst.GapPx
  }
}

export function isIdentity(card: CardPlacement): boolean {
  return card.x === 0 && card.y === 0 && card.scale === 1
}

/**
 * The `transform` that draws an element laid out on the cards' box at `card`, with the card's
 * scale in the `scale` property (both about the element's centre, so the translation is divided
 * by the scale it is applied under).
 */
export function cardTransform(card: CardPlacement): string {
  return `translate(${card.x / card.scale}px, ${card.y / card.scale}px)`
}

/** Where a card's title is drawn: unscaled, above the card, relative to the cards' box. */
export interface TitlePlacement {
  /** The point of the card its name is held at, in px. */
  readonly x: number
  /** The point of the name held there, as a share of its own width. */
  readonly anchor: number
  readonly y: number
}

/**
 * The title of a card drawn at `card`: `atEdge` of the way (0 to 1) from centred over the card to
 * starting at its left edge, where there is room for its icon before the name.
 */
export function titlePlace(box: WindowRect, card: CardPlacement, atEdge: number): TitlePlacement {
  const centre = box.width / 2 + card.x
  const start = centre - (box.width * card.scale) / 2 + CardConst.TitleIndentPx
  const top = (box.height * (1 - card.scale)) / 2 + card.y
  return {
    x: mix(centre, start, atEdge),
    anchor: mix(0.5, 0, atEdge),
    y: top - CardConst.TitleGapPx - CardConst.TitleHeightPx,
  }
}

function titlesAtEdge(spec: LookSpec): number {
  return spec.tuck ? 1 : 0
}

/** How far (px) a handle drag from slot `from` goes each way before it rubberbands. */
function handleReach(pitch: number, from: number, last: number): { left: number; right: number } {
  return { left: Math.min(from, 1) * pitch, right: Math.min(last - from, 1) * pitch }
}
