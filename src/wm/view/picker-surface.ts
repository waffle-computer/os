import type { WindowRect } from '../contract'
import type { WindowView, WmFrame } from '../engine/frame'
import { LayoutConst } from '../engine/geometry'
import { CardFrames, type CardFooter } from './card-frames'
import type { CardKey } from './card-springs'
import { drawnShare, type CardLayout, type CardPlacement } from './cards'
import { DeckTargetKind, OverviewDeck } from './deck'
import { FocusMark } from './focus-mark'
import type { PickerParts } from './picker'

interface StripDrawing {
  readonly keys: readonly CardKey[]
  readonly placed: readonly CardPlacement[]
  readonly showing: readonly boolean[]
  readonly arriving: string | undefined
  readonly raised: CardKey
  readonly progress: number
  readonly titlesAtEdge: number | null
}

/** Writes the handle, live frames and hit targets together on the strip's clock. */
export class PickerSurface {
  readonly handle: HTMLElement
  readonly deck: OverviewDeck
  readonly frames: CardFrames
  readonly mark: FocusMark
  readonly #signal: AbortSignal
  readonly #layer: HTMLElement
  #frame: WmFrame | null = null

  constructor(
    layer: HTMLElement,
    frame: (id: string) => HTMLElement | undefined,
    footer: CardFooter,
    parts: PickerParts,
    signal: AbortSignal,
  ) {
    this.#signal = signal
    this.#layer = layer
    const doc = layer.ownerDocument
    this.frames = new CardFrames(
      layer,
      frame,
      footer,
      signal,
      (id) => this.#frame?.windows.get(id)?.kind,
    )
    const handle = doc.createElement('div')
    handle.className = 'wos-home-handle'
    handle.setAttribute('aria-hidden', 'true')
    handle.hidden = true
    this.handle = handle
    this.deck = new OverviewDeck(doc, parts, signal)
    layer.append(handle, this.deck.element)
    this.mark = new FocusMark(this.deck.element, () => this.#drawFocus(), signal)
  }

  sync(order: readonly string[], frame: WmFrame): boolean {
    this.#frame = frame
    this.deck.sync(order, frame.windows)
    return this.#frame === frame
  }

  layOut(app: WindowRect, below: number, cards: CardLayout): void {
    const { style } = this.#layer
    style.bottom = `${-below}px`
    style.setProperty('--wos-app-height', `${app.height}px`)
    style.setProperty('--wos-card-height', `${cards.box.height}px`)
    this.deck.layOut(cards)
    const handle = this.handle.style
    handle.left = `${app.x}px`
    handle.top = `${app.y + app.height}px`
    handle.width = `${app.width}px`
    handle.height = `${LayoutConst.HomeHandlePx}px`
  }

  get focusedCard(): string | null {
    const target = this.deck.target(this.#layer.ownerDocument.activeElement)
    return target.kind === DeckTargetKind.Card ? target.id : null
  }

  focus(id: CardKey): void {
    const active = this.#layer.ownerDocument.activeElement as HTMLElement | null
    if (active && this.#layer.contains(active)) active.blur()
    if (!this.#signal.aborted) this.deck.focus(id)
  }

  draw({ keys, placed, showing, arriving, raised, progress, titlesAtEdge }: StripDrawing): void {
    // Dismissal can focus an offscreen client before the strip returns. Hiding it drops focus.
    const keepVisible = arriving ?? this.#frame?.focusedId
    for (const [slot, id] of keys.entries()) {
      const card = placed[slot]!
      const visible = showing[slot]! || id === keepVisible
      if (id !== null && !this.frames.draw(id, card, slot + 1, visible)) return
      if (titlesAtEdge !== null) this.deck.draw(id, card, titlesAtEdge)
    }
    this.frames.raise(raised)
    this.deck.raise(raised)
    this.#drawFocus()
    this.handle.style.opacity = String(1 - drawnShare(progress))
    this.frames.drawn(progress)
  }

  #drawFocus(): void {
    const marked = !this.deck.element.hidden && this.mark.shown
    this.frames.focus(marked ? this.focusedCard : null)
  }

  release(order: readonly string[], windows: ReadonlyMap<string, WindowView>): void {
    this.#frame = null
    this.handle.hidden = true
    this.deck.visible = false
    this.#layer.style.bottom = ''
    const dispose = this.deck.detach()
    try {
      this.frames.release(order, (id) => windows.get(id)?.visible ?? false)
    } finally {
      dispose()
    }
  }

  dispose(ids: Iterable<string>): void {
    this.frames.dispose(ids)
    this.handle.remove()
    this.deck.element.remove()
  }
}
