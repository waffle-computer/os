import { cardTransform, isIdentity, type CardPlacement } from './cards'

/** `data-wm-*` attributes on the window layer. */
const LayerAttr = {
  /** The overview is open: frames are cards and take no input. */
  Overview: 'data-wm-overview',
  /** Frames are drawn as cards right now. */
  Cards: 'data-wm-cards',
} as const

/** On one frame: its card is held, or landing, above the others. */
const RAISED = 'data-wm-raised'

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
  /** Frames drawn with a card transform. */
  readonly #posed = new Set<string>()
  #overview = false
  #cards = false
  #raised: string | null = null

  constructor(layer: HTMLElement, frame: (id: string) => HTMLElement | undefined) {
    this.#layer = layer
    this.#frame = frame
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

  /** Draws the frame for `id` at `card`, or hides it when it is not `shown`. */
  draw(id: string, card: CardPlacement, shown: boolean): void {
    const el = this.#frame(id)
    if (!el) return
    setHidden(el, !shown)
    if (!shown || isIdentity(card)) {
      if (this.#posed.delete(id)) clearPose(el)
      return
    }
    el.style.scale = String(card.scale)
    el.style.transform = cardTransform(card)
    this.#posed.add(id)
  }

  /** Draws the card of `id` above the others, and the one raised before it back among them. */
  raise(id: string | null): void {
    if (this.#raised === id) return
    for (const each of [this.#raised, id]) {
      if (each !== null) this.#frame(each)?.toggleAttribute(RAISED, each === id)
    }
    this.#raised = id
  }

  /** Every frame is drawn: they get compositor layers of their own only while they are cards. */
  drawn(): void {
    this.#mark(this.#overview || this.#posed.size > 0)
  }

  /** Drops what was kept for windows that are gone. */
  forget(live: ReadonlySet<string>): void {
    for (const id of Array.from(this.#posed)) {
      if (!live.has(id)) this.#posed.delete(id)
    }
  }

  /** Puts every frame back as itself, shown where the engine shows it. */
  release(order: readonly string[], shown: (id: string) => boolean): void {
    this.suspend(order, false)
    this.raise(null)
    for (const id of order) {
      const el = this.#frame(id)
      if (!el) continue
      setHidden(el, !shown(id))
      clearPose(el)
    }
    this.#posed.clear()
    this.#mark(false)
  }

  #mark(cards: boolean): void {
    if (this.#cards === cards) return
    this.#cards = cards
    this.#layer.toggleAttribute(LayerAttr.Cards, cards)
  }
}
