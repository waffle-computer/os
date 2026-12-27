import { WindowKind, type WindowKindValue } from '../contract'
import { expectFrame } from './shown'
import { cardTransform, drawnShare, isIdentity, RAISED, type CardPlacement } from './cards'

/** What is on the screen under a phone's windows: each card shows it under its own. */
export interface CardFooter {
  /** How tall it is (px), from under the home handle to the bottom of the screen. */
  height(): number
  /** It as it looks now under a terminal, for a card; `null` when nothing is there. */
  picture(): HTMLElement | null
  /** The cards draw it now, or no longer. */
  cover(covered: boolean): void
}

/** `data-wm-*` attributes on the window layer. */
const LayerAttr = {
  /** The overview is open: frames are cards and take no input. */
  Overview: 'data-wm-overview',
  /** Frames are drawn as cards right now. */
  Cards: 'data-wm-cards',
} as const

/** On one frame: its card has keyboard focus. */
const FOCUSED = 'data-wm-card-focused'

/** The card's place in the strip: each lies over the one to its left. */
const LEVEL_PROPERTY = '--wos-card-level'

/** What a frame shows only while it is a card. */
interface CardParts {
  /** The screen under the window. */
  readonly under: HTMLElement
  /** The dark it is tucked away in. */
  readonly shade: HTMLElement
  level: number
  dim: number
}

function part(doc: Document, className: string): HTMLElement {
  const el = doc.createElement('div')
  el.className = className
  el.setAttribute('aria-hidden', 'true')
  el.inert = true
  return el
}

function setHidden(el: HTMLElement, hidden: boolean): void {
  if (el.hidden !== hidden) el.hidden = hidden
}

function clearPose(el: HTMLElement): void {
  el.style.scale = ''
  el.style.transform = ''
}

/**
 * The window frames as the phone's strip draws them: posed as cards over their `translate` base
 * position, shown while their card is in view, and taking no input in the overview.
 */
export class CardFrames {
  readonly #layer: HTMLElement
  /** The frame element drawn for a window. */
  readonly #frame: (id: string) => HTMLElement | undefined
  readonly #footer: CardFooter
  readonly #signal: AbortSignal
  readonly #kind: (id: string) => WindowKindValue | undefined
  /** Frames drawn with a card transform. */
  readonly #posed = new Set<string>()
  /** A picture belongs to the frame that received it, even when a window ID is reused. */
  #pictured = new WeakSet<HTMLElement>()
  readonly #parts = new WeakMap<HTMLElement, CardParts>()
  /** Behind the cards, as opaque as the strip is far from the app. */
  readonly #backdrop: HTMLElement
  #overview = false
  #cards = false
  #raised: string | null = null
  #focused: string | null = null

  constructor(
    layer: HTMLElement,
    frame: (id: string) => HTMLElement | undefined,
    footer: CardFooter,
    signal: AbortSignal,
    kind: (id: string) => WindowKindValue | undefined,
  ) {
    this.#layer = layer
    this.#frame = frame
    this.#footer = footer
    this.#signal = signal
    this.#kind = kind
    this.#backdrop = part(layer.ownerDocument, 'wos-card-backdrop')
    layer.append(this.#backdrop)
  }

  /** Whether the frame for `id` is drawn as a card. */
  posed(id: string): boolean {
    return this.#posed.has(id)
  }

  /** Windows take no input while they are cards in the overview. */
  suspend(order: readonly string[], overview: boolean): void {
    this.#overview = overview
    this.#layer.toggleAttribute(LayerAttr.Overview, overview)
    for (const id of order) {
      const el = this.#frame(id)
      if (el && el.inert !== overview) el.inert = overview
    }
  }

  /** Has the frames of `ids`, and no others, made ready to be drawn. */
  expect(order: readonly string[], ids: readonly string[]): void {
    for (const id of order) {
      const el = this.#frame(id)
      if (el) expectFrame(el, ids.includes(id))
    }
  }

  /** A footer picture can retire the entire strip. Return false to interrupt this draw. */
  draw(id: string, card: CardPlacement, level: number, showing: boolean): boolean {
    const el = this.#frame(id)
    if (!el) return true
    setHidden(el, !showing)
    const inPlace = isIdentity(card)
    if (showing && (this.#overview || !inPlace)) {
      const parts = this.#parts.get(el) ?? this.#build(el)
      if (!this.#pictured.has(el) && !this.#picture(id, el, parts.under)) return false
      this.#dress(parts, el, card, level)
    }
    if (!showing || inPlace) {
      if (this.#posed.delete(id)) clearPose(el)
      return true
    }
    el.style.scale = String(card.scale)
    el.style.transform = cardTransform(card)
    this.#posed.add(id)
    return true
  }

  /** Draws the card of `id` above the others, and the one raised before it back among them. */
  raise(id: string | null): void {
    if (this.#raised === id) return
    this.#move(RAISED, this.#raised, id)
    this.#raised = id
  }

  /** Marks the card of `id` as the one with keyboard focus, and no other. */
  focus(id: string | null): void {
    if (this.#focused === id) return
    this.#move(FOCUSED, this.#focused, id)
    this.#focused = id
  }

  /**
   * Every frame is drawn, `progress` of the way to the picker: they get compositor layers of their
   * own only while they are cards.
   */
  drawn(progress: number): void {
    this.#backdrop.style.opacity = String(drawnShare(progress))
    this.#mark(this.#overview || this.#posed.size > 0)
  }

  /** `attribute` goes from the frame of one window to another's. */
  #move(attribute: string, from: string | null, to: string | null): void {
    if (from !== null) this.#frame(from)?.toggleAttribute(attribute, false)
    if (to !== null) this.#frame(to)?.toggleAttribute(attribute, true)
  }

  /** Writes what the frame of `id` shows as a card, apart from where it is drawn. */
  #dress(parts: CardParts, el: HTMLElement, card: CardPlacement, level: number): void {
    if (parts.level !== level) {
      parts.level = level
      el.style.setProperty(LEVEL_PROPERTY, String(level))
    }
    if (parts.dim === card.dim) return
    parts.dim = card.dim
    parts.shade.style.opacity = String(card.dim)
  }

  #build(el: HTMLElement): CardParts {
    const under = part(el.ownerDocument, 'wos-card-under')
    const shade = part(el.ownerDocument, 'wos-card-shade')
    const parts = { under, shade, level: 0, dim: 0 }
    el.append(under, shade)
    this.#parts.set(el, parts)
    return parts
  }

  /** A terminal's card shows the footer as it is when cards are first drawn. */
  #picture(id: string, el: HTMLElement, under: HTMLElement): boolean {
    this.#pictured.add(el)
    const terminal = this.#kind(id) === WindowKind.Terminal
    const picture = terminal ? this.#footer.picture() : null
    if (this.#signal.aborted) return false
    under.replaceChildren()
    if (picture) under.append(picture)
    return true
  }

  /** A departing card can be a live frame on another workspace. Release the strip's overrides. */
  forget(previous: readonly string[], live: ReadonlySet<string>): void {
    for (const id of previous) {
      if (live.has(id)) continue
      this.#posed.delete(id)
      const el = this.#frame(id)
      if (!el) continue
      el.inert = false
      expectFrame(el, false)
      clearPose(el)
      setHidden(el, true)
    }
  }

  /** Puts every frame back as itself, shown where the engine shows it. */
  release(order: readonly string[], shown: (id: string) => boolean): void {
    this.suspend(order, false)
    this.expect(order, [])
    this.raise(null)
    this.focus(null)
    for (const id of order) {
      const el = this.#frame(id)
      if (!el) continue
      setHidden(el, !shown(id))
      clearPose(el)
    }
    this.#posed.clear()
    this.drawn(0)
  }

  dispose(ids: Iterable<string>): void {
    this.#mark(false)
    this.#backdrop.remove()
    for (const id of ids) {
      const frame = this.#frame(id)
      if (!frame) continue
      const parts = this.#parts.get(frame)
      parts?.under.remove()
      parts?.shade.remove()
    }
  }

  #mark(cards: boolean): void {
    if (this.#cards === cards) return
    this.#cards = cards
    this.#pictured = new WeakSet()
    this.#layer.toggleAttribute(LayerAttr.Cards, cards)
    this.#footer.cover(cards)
  }
}
