import type { WindowRect } from '../contract'
import { sameRect } from '../engine/geometry'
import {
  CardConst,
  cardTransform,
  drawnShare,
  mix,
  RAISED,
  titlePlace,
  type CardLayout,
  type CardPlacement,
} from './cards'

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

/** How wide a card's name may be: it stays inside its card. */
const NAME_WIDTH_PROPERTY = '--wos-card-name-width'

interface DeckCard {
  readonly button: HTMLButtonElement
  readonly title: HTMLElement
  readonly icon: HTMLElement
  readonly name: HTMLElement
}

/** How deep a card is in the stack as its name starts to give way to its icon, and has. */
const NameFade = { From: 0.25, To: 0.6 } as const
/** No more of a card shows than its edge this deep, and its icon goes. */
const IconFade = { From: 2, To: 3 } as const

/** A stack shows no more of a card than its left edge: a terminal's number, an app's initial. */
function iconText(label: string): string {
  return /\d+$/.exec(label)?.[0] ?? label.trim().charAt(0).toUpperCase()
}

function opacity(depth: number, fade: { readonly From: number; readonly To: number }): string {
  return String(drawnShare((fade.To - depth) / (fade.To - fade.From)))
}

function px(value: number): string {
  return `${value}px`
}

/** Lays an element out on the cards' box, so the card transforms scale it about the same centre. */
function layOut(el: HTMLElement, box: WindowRect): void {
  el.style.left = px(box.x)
  el.style.top = px(box.y)
  el.style.width = px(box.width)
  el.style.height = px(box.height)
}

function pose(el: HTMLElement, card: CardPlacement): void {
  el.style.scale = String(card.scale)
  el.style.transform = cardTransform(card)
}

/**
 * The overview's glass: it sits above the window frames (which draw the cards) and holds one
 * transparent button per card, so taps, keyboard focus and screen readers reach the cards while
 * input to the windows themselves stays suspended. Titles are drawn unscaled above each card; a stack
 * shows only the icons of the cards tucked away in it. They move with `translate` alone, also from
 * one look's place to another's.
 */
export class OverviewDeck {
  readonly element: HTMLElement
  readonly #doc: Document
  readonly #cards = new Map<string, DeckCard>()
  readonly #newTerminal: HTMLButtonElement
  /** Where a card stands after it was moved, for screen readers. */
  readonly #place: HTMLElement
  #layout: CardLayout | null = null
  #rearranging = false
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
    this.#rearranging = rearranging
    this.#fitTitles()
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

  /** Lays every card out for `layout`; only a new box writes layout. */
  layOut(layout: CardLayout): void {
    const prev = this.#layout
    this.#layout = layout
    this.#fitTitles()
    if (prev && sameRect(prev.box, layout.box)) return
    layOut(this.#newTerminal, layout.box)
    for (const card of this.#cards.values()) this.#layOutCard(card, layout.box)
  }

  /**
   * Draws the card for window `id`, or the new-terminal card for `null`, at `card`, with its title
   * `atEdge` of the way from its middle to its left edge.
   */
  draw(id: string | null, card: CardPlacement, atEdge: number): void {
    if (id === null) {
      pose(this.#newTerminal, card)
      return
    }
    const deckCard = this.#cards.get(id)
    const layout = this.#layout
    if (!deckCard || !layout) return
    pose(deckCard.button, card)
    const { title, icon, name } = deckCard
    const at = titlePlace(layout.box, card, atEdge)
    title.style.translate = `calc(${at.x}px - ${100 * at.anchor}%) ${at.y}px`
    icon.style.opacity = String(atEdge)
    title.style.opacity = opacity(card.depth, IconFade)
    name.style.opacity = opacity(card.depth, NameFade)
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
    const icon = this.#doc.createElement('span')
    icon.className = 'wos-card-icon'
    const name = this.#doc.createElement('span')
    name.className = 'wos-card-name'
    title.append(icon, name)
    const card = { button, title, icon, name }
    if (this.#layout) this.#layOutCard(card, this.#layout.box)
    this.#cards.set(id, card)
    return card
  }

  #layOutCard(card: DeckCard, box: WindowRect): void {
    layOut(card.button, box)
    card.title.style.left = px(box.x)
    card.title.style.top = px(box.y)
  }

  /** Names are cut short at the width of their cards, in the look the cards are in or going to. */
  #fitTitles(): void {
    const layout = this.#layout
    if (!layout) return
    const share = this.#rearranging ? CardConst.RearrangeScale : layout.pickerScale
    const before = mix(CardConst.TitleMarginPx, CardConst.TitleIndentPx, layout.titlesAtEdge(1))
    const width = layout.box.width * share - before - CardConst.TitleMarginPx
    this.element.style.setProperty(NAME_WIDTH_PROPERTY, px(width))
  }

  #label(card: DeckCard, label: string): void {
    if (card.name.textContent === label) return
    card.name.textContent = label
    card.icon.textContent = iconText(label)
    card.button.setAttribute('aria-label', label)
  }
}
