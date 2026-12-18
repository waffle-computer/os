import type { WindowRect } from '../contract'
import { sameRect } from '../engine/geometry'
import { cardTransform, RAISED, titleOffset, type CardPlacement } from './cards'

/** What a press or click in the overview landed on. */
export const DeckTargetKind = {
  Card: 'card',
  NewTerminal: 'new-terminal',
  /** The glass between and around the cards. */
  Glass: 'glass',
} as const

export type DeckTarget =
  | { readonly kind: typeof DeckTargetKind.Card; readonly id: string }
  | { readonly kind: typeof DeckTargetKind.NewTerminal | typeof DeckTargetKind.Glass }

const GLASS_TARGET: DeckTarget = { kind: DeckTargetKind.Glass }
const NEW_TERMINAL_TARGET: DeckTarget = { kind: DeckTargetKind.NewTerminal }

const NEW_TERMINAL_ACTION = 'new-terminal'

/** On the glass while a card is held: the cards under it are smaller, and none opens. */
const REARRANGING = 'data-wm-rearranging'

interface DeckCard {
  readonly button: HTMLButtonElement
  readonly title: HTMLElement
}

function px(value: number): string {
  return `${value}px`
}

/** Lays an element out on the app rect, so the card transforms scale it about the app's centre. */
function layOut(el: HTMLElement, app: WindowRect): void {
  el.style.left = px(app.x)
  el.style.top = px(app.y)
  el.style.width = px(app.width)
  el.style.height = px(app.height)
}

function pose(el: HTMLElement, card: CardPlacement): void {
  el.style.scale = String(card.scale)
  el.style.transform = cardTransform(card)
}

/**
 * The overview's glass: it sits above the window frames (which draw the cards) and holds one
 * transparent button per card, so taps, keyboard focus and screen readers reach the cards while
 * input to the windows themselves stays suspended. Titles are drawn unscaled above each card.
 */
export class OverviewDeck {
  readonly element: HTMLElement
  readonly #doc: Document
  readonly #cards = new Map<string, DeckCard>()
  readonly #newTerminal: HTMLButtonElement
  /** Where a card stands after it was moved, for screen readers. */
  readonly #place: HTMLElement
  #app: WindowRect | null = null
  #raised: string | null = null

  constructor(doc: Document) {
    this.#doc = doc
    const glass = doc.createElement('div')
    glass.className = 'wos-overview'
    glass.setAttribute('role', 'group')
    glass.setAttribute('aria-label', 'Open windows')
    glass.hidden = true
    const newTerminal = doc.createElement('button')
    newTerminal.type = 'button'
    newTerminal.className = 'wos-card wos-card-new'
    newTerminal.dataset.action = NEW_TERMINAL_ACTION
    newTerminal.textContent = '+ Term'
    newTerminal.setAttribute('aria-label', 'New terminal')
    const place = doc.createElement('div')
    place.className = 'wos-overview-place'
    place.setAttribute('aria-live', 'polite')
    glass.append(newTerminal, place)
    this.element = glass
    this.#newTerminal = newTerminal
    this.#place = place
  }

  set visible(visible: boolean) {
    if (this.element.hidden === !visible) return
    this.element.hidden = !visible
    if (!visible) this.announce('')
  }

  set rearranging(rearranging: boolean) {
    this.element.toggleAttribute(REARRANGING, rearranging)
  }

  announce(place: string): void {
    this.#place.textContent = place
  }

  /**
   * Keeps one card per window, in `order` in the document too: the order focus moves in. A card that
   * leaves the document loses focus, so the focused one stays and the others move around it.
   */
  sync(order: readonly string[], label: (id: string) => string): void {
    const live = new Set(order)
    for (const [id, card] of Array.from(this.#cards)) {
      if (live.has(id)) continue
      card.button.remove()
      card.title.remove()
      this.#cards.delete(id)
    }
    for (const id of order) this.#label(this.#card(id), label(id))
    const focused = this.target(this.#doc.activeElement)
    const at = focused.kind === DeckTargetKind.Card ? order.indexOf(focused.id) : -1
    this.#stand(order.slice(at + 1), this.#newTerminal)
    const pivot = order[at]
    if (pivot !== undefined) this.#stand(order.slice(0, at), this.#card(pivot).title)
  }

  /** Puts the cards `ids`, in that order, right before `next` in the document. */
  #stand(ids: readonly string[], next: HTMLElement): void {
    let after = next
    for (const id of ids.toReversed()) {
      const { button, title } = this.#card(id)
      if (button.nextElementSibling !== after) {
        this.element.insertBefore(title, after)
        this.element.insertBefore(button, after)
      }
      after = title
    }
  }

  /** Lays every card out on `app`; only a new app rect writes layout. */
  layOut(app: WindowRect): void {
    if (this.#app && sameRect(this.#app, app)) return
    this.#app = app
    layOut(this.#newTerminal, app)
    for (const card of this.#cards.values()) this.#layOutCard(card, app)
  }

  /** Draws the card for window `id`, or the new-terminal card for `null`, at `card`. */
  draw(id: string | null, card: CardPlacement): void {
    if (id === null) {
      pose(this.#newTerminal, card)
      return
    }
    const deckCard = this.#cards.get(id)
    const app = this.#app
    if (!deckCard || !app) return
    pose(deckCard.button, card)
    const title = titleOffset(app, card)
    deckCard.title.style.translate = `${title.x}px ${title.y}px`
  }

  /** Draws the border and title of `id` above the other cards, and `+ Term`. */
  raise(id: string | null): void {
    if (this.#raised === id) return
    for (const each of [this.#raised, id]) {
      const card = each === null ? undefined : this.#cards.get(each)
      card?.button.toggleAttribute(RAISED, each === id)
      card?.title.toggleAttribute(RAISED, each === id)
    }
    this.#raised = id
  }

  /** The card `eventTarget` is in (cards hold only text, so it is the card or the glass). */
  target(eventTarget: EventTarget | null): DeckTarget {
    const el = eventTarget as HTMLElement | null
    if (!el || el === this.element || el.parentElement !== this.element) return GLASS_TARGET
    const id = el.dataset.cardId
    if (id !== undefined) return { kind: DeckTargetKind.Card, id }
    if (el.dataset.action === NEW_TERMINAL_ACTION) return NEW_TERMINAL_TARGET
    return GLASS_TARGET
  }

  /** A withdrawn card takes no focus, click or screen reader, until it is brought back. */
  withdraw(id: string, withdrawn: boolean): void {
    const button = this.#cards.get(id)?.button
    if (button) button.inert = withdrawn
  }

  /** Moves keyboard focus to the card for `id` (the new-terminal card for `null`). */
  focus(id: string | null): void {
    const button = id === null ? this.#newTerminal : this.#cards.get(id)?.button
    button?.focus({ preventScroll: true })
  }

  #card(id: string): DeckCard {
    const existing = this.#cards.get(id)
    if (existing) return existing
    const button = this.#doc.createElement('button')
    button.type = 'button'
    button.className = 'wos-card'
    button.dataset.cardId = id
    const title = this.#doc.createElement('span')
    title.className = 'wos-card-title'
    title.setAttribute('aria-hidden', 'true')
    const card = { button, title }
    if (this.#app) this.#layOutCard(card, this.#app)
    this.#cards.set(id, card)
    return card
  }

  #layOutCard(card: DeckCard, app: WindowRect): void {
    layOut(card.button, app)
    card.title.style.left = px(app.x)
    card.title.style.top = px(app.y)
    card.title.style.width = px(app.width)
  }

  #label(card: DeckCard, label: string): void {
    if (card.title.textContent === label) return
    card.title.textContent = label
    card.button.setAttribute('aria-label', label)
  }
}
