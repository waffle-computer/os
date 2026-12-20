import type { WindowRect } from '../contract'
import type { WindowView } from '../engine/frame'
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
import type { WmPartView } from './decoration'
import type { PickerActions, PickerParts } from './picker'

/** What a press or click in the overview landed on. */
export const DeckTargetKind = {
  Card: 'card',
  Action: 'action',
  /** The glass between and around the cards. */
  Glass: 'glass',
} as const

export type DeckTarget =
  | { readonly kind: typeof DeckTargetKind.Card; readonly id: string }
  | { readonly kind: typeof DeckTargetKind.Action | typeof DeckTargetKind.Glass }

const PROGRAMMATIC_FOCUS = -1
const GLASS_TARGET: DeckTarget = { kind: DeckTargetKind.Glass }
const ACTION_TARGET: DeckTarget = { kind: DeckTargetKind.Action }

/** How wide a card's name may be: it stays inside its card. */
const NAME_WIDTH_PROPERTY = '--wos-card-name-width'

interface DeckCard {
  readonly button: HTMLButtonElement
  readonly title: HTMLElement
  readonly icon: HTMLElement
  readonly name: HTMLElement
  readonly binding: WmPartView<WindowView>
  model: WindowView | null
}

/** How deep a card is in the stack as its name starts to give way to its icon, and has. */
const NameFade = { From: 0.25, To: 0.6 } as const
/** No more of a card shows than its edge this deep, and its icon goes. */
const IconFade = { From: 2, To: 3 } as const

/** A part may go away independently of the rest of the deck. */
function mount<Model>(build: (signal: AbortSignal) => WmPartView<Model>): WmPartView<Model> {
  const abort = new AbortController()
  try {
    const part = build(abort.signal)
    return {
      update: (model) => part.update(model),
      dispose() {
        abort.abort()
        part.dispose()
      },
    }
  } catch (error) {
    abort.abort()
    throw error
  }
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
  readonly #targets = new WeakMap<Element, DeckTarget>()
  readonly #parts: PickerParts
  readonly #signal: AbortSignal
  #action: { button: HTMLButtonElement; binding: WmPartView<string> } | null = null
  #layout: CardLayout | null = null
  #actionAvailable = true
  #rearranging = false
  #raised: string | null = null

  constructor(doc: Document, parts: PickerParts, signal: AbortSignal) {
    this.#parts = parts
    this.#signal = signal
    this.#doc = doc
    const glass = doc.createElement('div')
    glass.className = 'wos-overview'
    glass.setAttribute('role', 'group')
    glass.setAttribute('aria-label', 'Open windows')
    glass.tabIndex = PROGRAMMATIC_FOCUS
    glass.hidden = true
    this.element = glass
  }

  /** Revoke every target before releasing the footer. Only dispose this layout's parts. */
  detach(): () => void {
    const action = this.#action
    this.#action = null
    this.#layout = null
    if (action) {
      this.#targets.delete(action.button)
      action.button.remove()
    }
    const cards = Array.from(this.#cards.values())
    this.#cards.clear()
    for (const card of cards) this.#detach(card)
    return () => {
      for (const card of cards) card.binding.dispose()
      action?.binding.dispose()
    }
  }

  retire(id: string): void {
    const card = this.#cards.get(id)
    if (card) this.#remove(id, card)
  }

  #remove(id: string, card: DeckCard): void {
    this.#cards.delete(id)
    this.#detach(card)
    card.binding.dispose()
  }

  #detach(card: DeckCard): void {
    this.#targets.delete(card.button)
    card.button.remove()
    card.title.remove()
  }

  get actionAvailable(): boolean {
    return this.#actionAvailable
  }

  /** The terminal may be unavailable before the first phone frame or between mounts. */
  setActionAvailable(available: boolean, fallback: string | null): void {
    this.#actionAvailable = available
    const button = this.#action?.button
    if (!button) return
    const focused = this.#doc.activeElement === button
    button.disabled = !available
    if (!available && focused) this.focus(fallback)
  }

  set visible(visible: boolean) {
    if (this.element.hidden === !visible) return
    this.element.hidden = !visible
    // The shell restores focus in this turn, before hiding a card necessarily blurs it.
    const active = this.#doc.activeElement as HTMLElement | null
    if (!visible && active && this.element.contains(active)) active.blur()
  }

  set rearranging(rearranging: boolean) {
    this.#rearranging = rearranging
    this.#fitTitles()
  }

  /**
   * Keeps one card per window, in `order` in the document too: the order focus moves in. A card that
   * leaves the document loses focus, so the focused one stays and the others move around it.
   */
  sync(order: readonly string[], windows: ReadonlyMap<string, WindowView>): void {
    if (this.#signal.aborted) return
    const live = new Set(order)
    for (const [id, card] of this.#cards) {
      if (!live.has(id)) this.#remove(id, card)
    }
    if (this.#signal.aborted) return
    if (!this.#action && !this.#mountAction()) return
    if (!this.#action || !this.#updateCards(order, windows)) return
    const focused = this.target(this.#doc.activeElement)
    const at = focused.kind === DeckTargetKind.Card ? order.indexOf(focused.id) : -1
    this.#stand(order.slice(at + 1), this.#action.button)
    const pivot = order[at]
    if (pivot !== undefined) this.#stand(order.slice(0, at), this.#cards.get(pivot)!.title)
  }

  /** Only roll back bindings created by this pass, including a failed initial update. */
  #updateCards(order: readonly string[], windows: ReadonlyMap<string, WindowView>): boolean {
    const action = this.#action
    let added: Map<string, DeckCard> | undefined
    try {
      for (const id of order) {
        const model = windows.get(id)!
        const card = this.#cards.get(id) ?? this.#build(id)
        if (!card) return false
        if (card.model === model) continue
        if (!card.model) (added ??= new Map()).set(id, card)
        if (card.model?.label !== model.label) card.button.setAttribute('aria-label', model.label)
        card.binding.update(model)
        if (this.#action !== action || this.#cards.get(id) !== card) return false
        card.model = model
      }
      return true
    } catch (error) {
      if (added) this.#rollback(added)
      throw error
    }
  }

  #rollback(added: ReadonlyMap<string, DeckCard>): void {
    for (const [id, card] of added) {
      if (this.#cards.get(id) === card) this.#remove(id, card)
    }
  }

  /** Puts the cards `ids`, in that order, right before `next` in the document. */
  #stand(ids: readonly string[], next: HTMLElement): void {
    let after = next
    for (const id of ids.toReversed()) {
      const { button, title } = this.#cards.get(id)!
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
    if (this.#action) layOut(this.#action.button, layout.box)
    for (const card of this.#cards.values()) this.#layOutCard(card, layout.box)
  }

  /**
   * Draws the card for window `id`, or the action for `null`, at `card`, with its title
   * `atEdge` of the way from its middle to its left edge.
   */
  draw(id: string | null, card: CardPlacement, atEdge: number): void {
    if (id === null) {
      if (this.#action) pose(this.#action.button, card)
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

  /** Draws the border and title of `id` above the other cards, and the action. */
  raise(id: string | null): void {
    if (this.#raised === id) return
    for (const each of [this.#raised, id]) {
      const card = each === null ? undefined : this.#cards.get(each)
      card?.button.toggleAttribute(RAISED, each === id)
      card?.title.toggleAttribute(RAISED, each === id)
    }
    this.#raised = id
  }

  /** Only the registered button gives a nested icon or label its meaning. */
  target(eventTarget: EventTarget | null): DeckTarget {
    let node = eventTarget as Element | null
    while (node && node !== this.element) {
      const target = this.#targets.get(node)
      if (target) return target
      node = node.parentElement
    }
    return GLASS_TARGET
  }

  /** A withdrawn card takes no focus, click or screen reader, until it is brought back. */
  withdraw(id: string, withdrawn: boolean): void {
    const button = this.#cards.get(id)?.button
    if (button) button.inert = withdrawn
  }

  /** Moves keyboard focus to the card for `id` (the action for `null`). */
  focus(id: string | null): void {
    const button = id === null ? this.#action?.button : this.#cards.get(id)?.button
    const target = button?.disabled ? this.element : button
    target?.focus({ preventScroll: true })
  }

  /** A chooser may keep the launch action only while its own binding is current. */
  activate(actions: PickerActions): boolean {
    const action = this.#action
    if (!action || this.#signal.aborted) return false
    const current = () => this.#action === action && !this.#signal.aborted
    this.#parts.action.activate({
      newTerminal: () => {
        if (current()) actions.newTerminal()
      },
    })
    return current()
  }

  #mountAction(): boolean {
    const { action } = this.#parts
    const button = this.#doc.createElement('button')
    button.type = 'button'
    button.className = 'wos-card wos-card-action'
    button.setAttribute('aria-label', action.label)
    button.disabled = !this.#actionAvailable
    const binding = mount<string>((signal) => action.mount({ button, signal }))
    // The host can synchronously leave phone layout or mount a new action before returning.
    if (this.#signal.aborted || !this.#layout || this.#action) {
      binding.dispose()
      return false
    }
    // A custom mount can change terminal admission before returning.
    button.disabled = !this.#actionAvailable
    this.#action = { button, binding }
    this.#targets.set(button, ACTION_TARGET)
    layOut(button, this.#layout.box)
    this.element.append(button)
    binding.update(action.label)
    return this.#action?.button === button
  }

  #build(id: string): DeckCard | null {
    const action = this.#action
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
    const binding = mount<WindowView>((signal) => this.#parts.card({ button, icon, name, signal }))
    if (this.#signal.aborted || this.#action !== action) {
      binding.dispose()
      return null
    }
    const card = { button, title, icon, name, binding, model: null }
    this.#targets.set(button, { kind: DeckTargetKind.Card, id })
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
}
