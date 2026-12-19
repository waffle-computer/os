import type { CardLookValue, WindowRect } from '../contract'
import {
  DestinationKind,
  Direction,
  WmCommandKind,
  type Destination,
  type WmCommand,
} from '../engine/commands'
import type { OutputView, WmFrame } from '../engine/frame'
import { LayoutConst, sameRect } from '../engine/geometry'
import { DismissReason, OVERVIEW_LAYER } from '../engine/layers'
import { Presentation } from '../engine/model'
import { sameIds } from '../engine/order'
import {
  GestureEndKind,
  GestureSensor,
  type GestureClock,
  type GestureEnd,
  type GestureHandler,
} from '../sensors/gesture'
import {
  closesCard,
  GestureAxis,
  opensOverview,
  rubberClamp,
  snapSlot,
  SwipeConst,
  unrubberClamp,
  type GestureAxisValue,
  type SwipeRelease,
} from '../sensors/swipe'
import { appsAt, arrivalOrder, type Arrival } from './arrival'
import { CardFrames, type CardFooter } from './card-frames'
import type { CardKey } from './card-springs'
import { CardLayout, drawnShare, type CardPlacement, type HandlePose } from './cards'
import { DeckTargetKind, OverviewDeck } from './deck'
import { FocusMark } from './focus-mark'
import { Rearrange } from './rearrange'
import { SpringPreset, type SpringParams } from './spring'
import { cardsOf, StripMotion, type StripTarget, type StripVelocity } from './strip'
import { followCard } from './strip-order'

/** What the phone view asks of the window manager. */
export interface PhoneActions {
  /** Runs commands through the engine and draws their frame before returning. */
  run(commands: readonly WmCommand[]): void
  newTerminal(): void
  /** The frame element drawn for window `id`. */
  frame(id: string): HTMLElement | undefined
  /** Whether motion plays (users who ask for reduced motion get none). */
  animated(): boolean
  /** The strip came to rest, so the windows stand where they are drawn. */
  layoutApplied(): void
  /** The screen under the app, which its card shows too. */
  readonly footer: CardFooter
}

/** Animation frames and the time they run at, in ms, and the timers of holds. */
export interface PhoneClock extends GestureClock {
  now(): number
}

/** A dropped frame never advances the springs by more than this. */
const MAX_STEP_MS = 64
const MS_PER_SECOND = 1000
// Focusing a new window can stall Safari while it opens the keyboard and builds the terminal.
// Spend at most one 60 Hz frame per draw on the arrival, so the stall cannot consume the zoom.
const ARRIVAL_STEP_MS = MS_PER_SECOND / 60
/** Dragging a card up closes it as it would one this tall, as a share of the screen. */
const CLOSE_SHARE = 0.6

const DragKind = {
  /** Pressed, no axis yet. */
  Press: 'press',
  Handle: 'handle',
  /** Scrolls the overview strip. */
  Pan: 'pan',
  /** Lifts one card toward closing it. */
  Lift: 'lift',
  /** Holds one card to change its place in the strip. */
  Held: 'held',
  /** A vertical drag with nothing to lift moves the strip a little and springs back. */
  Nudge: 'nudge',
} as const

type DragKindValue = (typeof DragKind)[keyof typeof DragKind]

interface Drag {
  kind: DragKindValue
  /**
   * The slot the drag is measured from; it stays with its card when others come or go. A held card
   * that is put back leaves the strip on it.
   */
  slot: number
  /**
   * Where the finger's travel starts from (px): an interrupted settle continues from its pose, and
   * windows that change go on from the pose drawn then.
   */
  baseX: number
  baseY: number
  /** How far the finger has moved since the press, or the hold (px). */
  dx: number
  dy: number
  /** The card pressed, if any: a press goes on without the card of a window that closes. */
  id: string | null
}

/** A flicked card flies off; its window is asked to close once it is out of sight. */
const FlickState = {
  Flying: 'flying',
  Closing: 'closing',
} as const

type FlickStateValue = (typeof FlickState)[keyof typeof FlickState]

const OPEN_OVERVIEW: WmCommand = { kind: WmCommandKind.OpenLayer, layer: OVERVIEW_LAYER }
const CLOSE_OVERVIEW: WmCommand = {
  kind: WmCommandKind.DismissLayer,
  id: OVERVIEW_LAYER.id,
  reason: DismissReason.Owner,
}

const NO_COMMANDS: readonly WmCommand[] = []
const EMPTY_IDS: readonly string[] = []

/** Where the card in `slot` of `order` stands: before the next one, or after them all. */
function standing(order: readonly string[], slot: number): Destination {
  const next = order[slot + 1]
  if (next !== undefined) {
    return { kind: DestinationKind.Beside, windowId: next, side: Direction.Left }
  }
  return { kind: DestinationKind.Beside, windowId: order[slot - 1]!, side: Direction.Right }
}

/** How far up (px, negative) a vertical drag goes before it rubberbands: a lifted card, anywhere. */
function freeUp(kind: DragKindValue): number {
  return kind === DragKind.Lift ? -Infinity : 0
}

function hasOverview(frame: WmFrame): boolean {
  return frame.layers.some((layer) => layer.id === OVERVIEW_LAYER.id)
}

/**
 * Desktop mode on a phone: the home handle under the app, the overview of app cards, and the
 * spring-driven strip both draw. The engine owns which windows exist, their order and focus;
 * this view owns only the continuous motion between its discrete commands (`OpenLayer`, `Focus`,
 * `Close`, `Place`, `DismissLayer`), so every gesture is interruptible and the engine never
 * solves while a finger moves. Cards keep the engine's window order whichever app is in front, and
 * a held card stands in a provisional one (`Rearrange`) until it is dropped. Frames are drawn
 * as cards with the CSS `scale` and `transform` properties over their `translate` base position:
 * composite-only motion.
 */
export class PhoneView {
  /** The home handle; the deck's glass follows it in the layer. */
  readonly handle: HTMLElement
  readonly #deck: OverviewDeck
  readonly #doc: Document
  readonly #layer: HTMLElement
  readonly #actions: PhoneActions
  readonly #clock: PhoneClock
  readonly #motion = new StripMotion()
  readonly #handleSensor: GestureSensor
  readonly #deckSensor: GestureSensor
  readonly #frames: CardFrames
  readonly #mark: FocusMark
  readonly #flicked = new Map<string, FlickStateValue>()
  #active = false
  #overview = false
  #app: WindowRect | null = null
  #look: CardLookValue
  /** Where cards are drawn, for this app rect and look. */
  #cards: CardLayout | null = null
  /** Windows in strip order, which is the engine's window order. */
  #order: readonly string[] = EMPTY_IDS
  /** The same windows, the front app first, then the last used. */
  #recent: readonly string[] = EMPTY_IDS
  #drag: Drag | null = null
  /** The card a finger holds, for as long as the drag is `Held`. */
  #rearrange: Rearrange | null = null
  /** The overview is giving focus to its front card, which must not move the strip. */
  #focusingFront = false
  /** The app the strip is settling on, which comes to the front once it rests. */
  #going: string | null = null
  /** The window that opened in front, until the strip rests on it or a finger drags it away. */
  #arrival: Arrival | null = null
  #tick: number | null = null
  #last = 0

  constructor(
    layer: HTMLElement,
    actions: PhoneActions,
    look: CardLookValue,
    clock: PhoneClock,
    signal: AbortSignal,
  ) {
    this.#look = look
    this.#doc = layer.ownerDocument
    this.#layer = layer
    this.#actions = actions
    this.#clock = clock
    this.#frames = new CardFrames(layer, (id) => actions.frame(id), actions.footer, signal)
    const handle = this.#doc.createElement('div')
    handle.className = 'wos-home-handle'
    handle.setAttribute('aria-hidden', 'true')
    handle.hidden = true
    this.handle = handle
    this.#deck = new OverviewDeck(this.#doc)
    layer.append(handle, this.#deck.element)
    this.#handleSensor = new GestureSensor(handle, this.#handleGestures(), clock, signal)
    const glass = this.#deck.element
    this.#deckSensor = new GestureSensor(glass, this.#deckGestures(), clock, signal)
    this.#mark = new FocusMark(glass, () => this.#drawFocus(), signal)
    glass.addEventListener('click', (event) => this.#onDeckClick(event), { signal })
    glass.addEventListener('focusin', (event) => this.#onDeckFocus(event), { signal })
  }

  dispose(frame: WmFrame | null): void {
    if (frame) this.#deactivate(frame)
    // The strip may already have given its windows back to the desktop.
    this.#frames.dispose(frame?.windows.keys() ?? [])
    this.handle.remove()
    this.#deck.element.remove()
  }

  /** Whether the frame for `id` is drawn as a card (it then leaves without an exit fade). */
  posed(id: string): boolean {
    return this.#frames.posed(id)
  }

  /** Whether the strip is bringing in window `id`, which just opened: it needs no entrance of its own. */
  arriving(id: string): boolean {
    return this.#arrival?.id === id
  }

  /** A handle or strip drag (not just a press) is in progress. */
  get dragging(): boolean {
    return this.#handleSensor.dragging || this.#deckSensor.dragging
  }

  /** Abandons any press on the handle or the strip; returns whether one was a drag. */
  cancelGestures(): boolean {
    const handle = this.#handleSensor.cancel()
    const deck = this.#deckSensor.cancel()
    return handle || deck
  }

  /** Lays the overview out in another look; every card goes there from where it is drawn. */
  setLook(look: CardLookValue): void {
    if (look === this.#look) return
    const from = this.#look
    this.#look = look
    this.#putBack()
    if (!this.#cards) return
    this.#cards = new CardLayout(this.#cards.box, look, from)
    this.#deck.layOut(this.#cards)
    this.#motion.changeLook()
    if (!this.#actions.animated()) this.#motion.land()
    this.#regrip()
    this.#draw()
    this.#startTicking()
  }

  /** Opens the overview, or returns from it to the front app. */
  toggle(): boolean {
    if (!this.#active) return false
    if (this.#overview) {
      // A strip drag still under the finger would take the return back when it lets go.
      this.#deckSensor.cancel()
      this.#returnToFront()
      return true
    }
    // A switch the finger let go of still counts; one under the finger does not.
    this.#handleSensor.cancel()
    this.#openOverview(this.#going)
    return true
  }

  /** The card with keyboard focus in the open overview, unless a finger or a pick has the strip. */
  get focusedCard(): string | null {
    if (!this.#overview || this.#drag || this.#going !== null) return null
    const card = this.#deck.target(this.#doc.activeElement)
    return card.kind === DeckTargetKind.Card ? card.id : null
  }

  /** A command was run for window `id`: the strip is on its card if that has keyboard focus. */
  arranged(id: string): void {
    if (this.focusedCard === id) this.#panTo(this.#order.indexOf(id))
  }

  /** Draws `output` after its frames were written. */
  render(frame: WmFrame, output: OutputView): void {
    const app = output.appRect
    if (output.presentation !== Presentation.Single || !app) {
      this.#deactivate(frame)
      return
    }
    const wasActive = this.#active
    this.#active = true
    const overview = hasOverview(frame)
    if (!overview || !this.#staysHeld(output, app)) this.#putBack()
    const opened = overview && !this.#overview
    const closed = !overview && this.#overview
    this.#overview = overview
    this.#layOut(app)
    if (!this.#active) return
    this.#deck.sync(output.windowIds, (id) => frame.windows.get(id)?.label ?? id)
    this.#follow(output, wasActive)
    this.#frames.suspend(this.#order, overview)
    if (opened) this.#opened()
    if (closed) this.#closed()
    if (!this.#active) return
    this.handle.hidden = overview || this.#order.length === 0
    this.#deck.visible = overview
    this.#draw()
    if (opened && this.#active) this.#focusFront()
    if (!this.#motion.resting) this.#startTicking()
  }

  get #lastSlot(): number {
    return Math.max(0, this.#order.length - 1)
  }

  /** The strip at rest on the front app. */
  get #appRest(): StripTarget {
    const front = this.#recent[0]
    return { progress: 0, slot: front === undefined ? 0 : this.#order.indexOf(front) }
  }

  /** The card the overview opens on and returns to: the front app's, unless it was flicked. */
  get #frontCard(): string | undefined {
    return this.#recent.find((id) => !this.#flicked.has(id))
  }

  #layOut(app: WindowRect): void {
    const prev = this.#app
    this.#app = app
    if (prev && sameRect(prev, app)) return
    const below = this.#actions.footer.height()
    if (!this.#active) return
    this.#cards = this.#layOutCards(app, below)
    this.#deck.layOut(this.#cards)
    const { style } = this.handle
    style.left = `${app.x}px`
    style.top = `${app.y + app.height}px`
    style.width = `${app.width}px`
    style.height = `${LayoutConst.HomeHandlePx}px`
  }

  /**
   * A card is the app and the screen under it. The layer reaches down over that, so the cards can
   * be drawn there, and a frame keeps its window at the app's size in its card.
   */
  #layOutCards(app: WindowRect, below: number): CardLayout {
    const height = app.height + LayoutConst.HomeHandlePx + below
    const { style } = this.#layer
    style.bottom = `${-below}px`
    style.setProperty('--wos-app-height', `${app.height}px`)
    style.setProperty('--wos-card-height', `${height}px`)
    return new CardLayout({ ...app, height }, this.#look)
  }

  /** Whether a card held now can stay so through a frame that draws `output` on `app`. */
  #staysHeld(output: OutputView, app: WindowRect): boolean {
    const held = this.#rearrange
    if (!held || !this.#app) return true
    return sameRect(this.#app, app) && output.windowIds.includes(held.id)
  }

  /** Follows the engine's windows: their order, and which of them is in front. */
  #follow(output: OutputView, wasActive: boolean): void {
    const prev = this.#order
    const front = this.#recent[0]
    // The engine only falls back to the last used app still there: any other front was brought.
    const fallback = this.#recent.find((id) => output.recentIds.includes(id))
    this.#order = output.windowIds
    this.#recent = output.recentIds
    if (!wasActive) {
      this.#motion.jump(this.#appRest)
      return
    }
    if (this.#opensInMotion(prev)) {
      this.#arrive(prev)
      return
    }
    const reordered = !sameIds(prev, this.#order)
    const brought = this.#recent[0] !== fallback
    if (!reordered && !brought) return
    if (reordered) this.#forget(new Set(this.#order))
    if (this.#overview && reordered) this.#keepCentred(prev)
    if (!this.#overview) this.#followApp(prev, this.#carriesOn(front, brought))
    this.#regrip()
  }

  /**
   * Whether a switch may stay on its app. One under a finger does while the `front` app stays in
   * front; one let go of does until another app is `brought` there, so it still lands when the app
   * it left closes. So does a window on its way in.
   */
  #carriesOn(front: string | undefined, brought: boolean): boolean {
    if (this.#drag) return this.#recent[0] === front
    return (this.#going !== null || this.#arrival !== null) && !brought
  }

  /**
   * Whether the app in front is a window that opened since the windows `prev` were drawn, and comes
   * in along the strip. It does not where no other app is on the screen to come in beside, nor
   * under a finger on the handle.
   */
  #opensInMotion(prev: readonly string[]): boolean {
    const front = this.#recent[0]
    if (front === undefined || prev.includes(front)) return false
    if (this.#overview || this.#drag?.kind === DragKind.Handle) return false
    if (!this.#actions.animated()) return false
    return this.#drawnAsCards || this.#onScreen(prev).length > 0
  }

  /** The apps of `prev` the strip shows, while no card does, that are still open. */
  #onScreen(prev: readonly string[]): readonly string[] {
    const shown = appsAt(this.#drawnOrder(prev), this.#motion.slot.value)
    return shown.filter((id) => this.#order.includes(id))
  }

  get #drawnAsCards(): boolean {
    return drawnShare(this.#motion.progress.value) > 0
  }

  /**
   * The window that opened in front comes in from where the strip is drawn. Out of the overview its
   * card zooms in from its place in the strip, as a picked one does. Over an app it slides in from
   * its side, as a switch to the app beside it does, wherever in the strip the two are.
   */
  #arrive(prev: readonly string[]): void {
    const id = this.#recent[0]!
    this.#forget(new Set(this.#order))
    if (this.#drawnAsCards) this.#arriveAsCard(id, prev)
    else this.#arriveBeside(id, prev)
    this.#settle(this.#appRest, null, null, SpringPreset.AppSwitch)
  }

  /** The new card is in its place at once: where `+ Term` was, at the end of the strip. */
  #arriveAsCard(id: string, prev: readonly string[]): void {
    this.#arrival = { id, beside: EMPTY_IDS, picker: this.#placement(this.#cards!) }
    const from = snapSlot(this.#motion.slot.target, 0, prev.length + 1)
    const onTerm = from === prev.length
    const to = onTerm ? this.#lastSlot : followCard(prev, this.#order, from)
    this.#motion.reorder(prev, this.#order, to - from)
  }

  #arriveBeside(id: string, prev: readonly string[]): void {
    const beside = this.#onScreen(prev)
    const was = this.#drawnOrder(prev).indexOf(beside[0]!)
    this.#arrival = { id, beside }
    this.#motion.shift(this.#drawnOrder(this.#order).indexOf(beside[0]!) - was)
  }

  /** The windows `order` as the strip draws them now. */
  #drawnOrder(order: readonly string[]): readonly string[] {
    return this.#arrival ? arrivalOrder(order, this.#arrival) : order
  }

  /** Every window is drawn in its own place again, where a finger or the overview looks for it. */
  #standInPlace(): void {
    if (!this.#arrival) return
    const drawn = this.#drawnOrder(this.#order)
    this.#arrival = null
    this.#motion.reorder(drawn, this.#order, 0)
    this.#startTicking()
  }

  /**
   * Outside the overview the strip shows the front app at once, whatever closed or was focused. A
   * switch that `carriesOn` stays on its app while that app is open; under any other the strip
   * centres the front app, and a finger on the handle starts over from there.
   */
  #followApp(prev: readonly string[], carriesOn: boolean): void {
    const drag = this.#drag?.kind === DragKind.Handle ? this.#drag : null
    const from = Math.round(drag ? drag.slot : this.#motion.slot.target)
    const app = prev[from]
    const kept = carriesOn && app !== undefined ? this.#order.indexOf(app) : -1
    if (kept >= 0) {
      this.#carryStrip(prev, kept - from)
      if (!drag) return
      drag.slot = kept
      // A throw is at the app beside this one: another app there now is not what it was thrown at.
      const ahead = this.#handleSensor.heading
      if (prev[from + ahead] !== this.#order[kept + ahead]) this.#handleSensor.forgetSpeed()
      return
    }
    this.#going = null
    this.#arrival = null
    const front = this.#appRest
    if (!drag) {
      this.#motion.jump(front)
      return
    }
    // What the strip carried, and the finger's pull and speed, were toward another app's neighbours.
    this.#motion.slot.jump(front.slot)
    drag.slot = front.slot
    drag.baseY += drag.dy
    drag.dx = 0
    drag.dy = 0
    this.#handleSensor.restart()
  }

  /** The strip goes on `shift` slots further along; the cards around a new window slide there. */
  #carryStrip(prev: readonly string[], shift: number): void {
    if (!this.#arrival) {
      this.#motion.shift(shift)
      return
    }
    this.#motion.reorder(this.#drawnOrder(prev), this.#drawnOrder(this.#order), shift)
  }

  /** The windows or the look changed under a drag: the finger goes on from what the strip draws now. */
  #regrip(): void {
    const drag = this.#drag
    const cards = this.#cards
    if (!drag || !cards) return
    if (drag.kind === DragKind.Handle) {
      const origin = cards.handleOrigin(this.#motion.pose, drag.slot, this.#lastSlot)
      drag.baseX = origin.x - drag.dx
      return
    }
    const closed = drag.id !== null && !this.#order.includes(drag.id)
    if (drag.kind === DragKind.Press && closed) drag.id = null
    if (drag.kind === DragKind.Pan) this.#gripStrip(drag, cards)
  }

  /** The finger goes on from where the strip is drawn, which may be pulled past an end. */
  #gripStrip(drag: Drag, cards: CardLayout): void {
    const pitch = cards.pitch(this.#motion.pose)
    const drawn = this.#motion.slot.value * pitch
    const slot = unrubberClamp(drawn, 0, this.#order.length * pitch, cards.box.width)
    drag.slot = (slot + drag.dx) / pitch
  }

  /**
   * The overview stays on its centred card while others come and go, and every card slides from
   * where it was drawn. A finger keeps the strip where it pulled it, or on the card it holds.
   */
  #keepCentred(prev: readonly string[]): void {
    const order = this.#order
    const held = this.#rearrange
    if (held && this.#drag) {
      this.#drag.slot = followCard(prev, order, this.#drag.slot)
      held.windowsChanged(order)
      return
    }
    // A strip pulled past an end is still on the card there.
    const from = snapSlot(this.#motion.slot.target, 0, prev.length + 1)
    const to = followCard(prev, order, from)
    this.#motion.reorder(prev, order, to - from)
    if (!this.#actions.animated()) this.#motion.asides.clear()
    // The picked app closed on the way in: the overview stays.
    if (this.#going === null || order.includes(this.#going)) return
    this.#settle({ progress: 1, slot: to }, null)
  }

  /** Drops what was kept for windows that are gone. */
  #forget(live: ReadonlySet<string>): void {
    this.#frames.forget(live)
    for (const id of Array.from(this.#flicked.keys())) {
      if (!live.has(id)) this.#flicked.delete(id)
    }
    this.#motion.forget(live)
  }

  #opened(): void {
    this.#standInPlace()
    this.#mark.hide()
    this.#dropLifts()
    const card = this.#frontCard
    const slot = card === undefined ? this.#order.length : this.#order.indexOf(card)
    this.#settle({ progress: 1, slot }, null)
  }

  /**
   * However the overview closed (a pick that ran, Escape mid-zoom, a new window), the strip
   * settles on the engine's front app, and a pick still on its way is dropped.
   */
  #closed(): void {
    this.#deckSensor.cancel()
    this.#dropLifts()
    this.#settle(this.#appRest, null)
  }

  /** Flicked cards fly on until their windows are asked to close; the rest drop back. */
  #dropLifts(): void {
    for (const id of this.#motion.lifts.keys) {
      if (id === null || this.#flicked.get(id) === FlickState.Flying) continue
      this.#unflick(id)
      this.#motion.lifts.delete(id)
    }
  }

  /** Card `id` flies off: it is gone for focus and screen readers while its window closes. */
  #flick(id: string): void {
    this.#flicked.set(id, FlickState.Flying)
    this.#deck.withdraw(id, true)
  }

  /** The window behind a flicked card is still there: its card is back in the overview. */
  #unflick(id: string): void {
    if (this.#flicked.delete(id)) this.#deck.withdraw(id, false)
  }

  /** The overview takes keyboard focus from the app, which also closes a phone's keyboard. */
  #focusFront(): void {
    const active = this.#doc.activeElement as HTMLElement | null
    if (active && this.#layer.contains(active)) active.blur()
    if (!this.#active) return
    this.#focusingFront = true
    this.#deck.focus(this.#frontCard ?? null)
    this.#focusingFront = false
  }

  #deactivate(frame: WmFrame): void {
    if (!this.#active) return
    this.#active = false
    this.#drag = null
    this.#letGo()
    this.#going = null
    this.#arrival = null
    this.#handleSensor.cancel()
    this.#deckSensor.cancel()
    this.#stopTicking()
    const order = this.#order
    for (const id of Array.from(this.#flicked.keys())) this.#unflick(id)
    this.#order = EMPTY_IDS
    this.#recent = EMPTY_IDS
    this.#overview = false
    this.#motion.reset()
    this.handle.hidden = true
    this.#deck.visible = false
    this.#layer.style.bottom = ''
    this.#app = null
    this.#cards = null
    this.#frames.release(order, (id) => frame.windows.get(id)?.visible ?? false)
  }

  /** A change in height can change the picker's fit. Finish a zoom from the one on screen. */
  #placement(cards: CardLayout): CardLayout {
    const picker = this.#arrival?.picker
    if (picker && picker.box.width === cards.box.width && picker.look === cards.look) return picker
    return cards
  }

  /** Draws every card the strip brings into view. */
  #draw(): void {
    const cards = this.#cards
    if (!this.#active || !cards) return
    const { pose, raised } = this.#motion
    const order = this.#rearrange?.order ?? this.#drawnOrder(this.#order)
    const keys = this.#overview ? cardsOf(order) : order
    const layout = this.#placement(cards)
    const placed = keys.map((key, slot) => layout.place(pose, slot, this.#motion.away(key)))
    const showing = cards.showing(placed, raised === null ? -1 : keys.indexOf(raised))
    for (const [slot, id] of order.entries()) {
      // A hidden window takes no keyboard focus, and a new one has it before it is on the screen.
      const shown = showing[slot]! || this.arriving(id)
      if (!this.#frames.draw(id, placed[slot]!, slot + 1, shown)) return
    }
    if (this.#overview) this.#drawDeck(keys, placed, cards.titlesAtEdge(pose.morph))
    this.#frames.raise(raised)
    this.#deck.raise(raised)
    this.#drawFocus()
    // The app carries the handle away with it.
    this.handle.style.opacity = String(1 - drawnShare(pose.progress))
    this.#frames.drawn(pose.progress)
  }

  #drawDeck(
    keys: readonly CardKey[],
    placed: readonly CardPlacement[],
    titlesAtEdge: number,
  ): void {
    for (const [slot, key] of keys.entries()) this.#deck.draw(key, placed[slot]!, titlesAtEdge)
  }

  /** The card with keyboard focus is marked where it is drawn, under the ones that lie over it. */
  #drawFocus(): void {
    const focused = this.#deck.target(this.#doc.activeElement)
    const marked = this.#overview && this.#mark.shown && focused.kind === DeckTargetKind.Card
    this.#frames.focus(marked ? focused.id : null)
  }

  /** Heads for `target`, then brings `going` to the front; without motion both happen at once. */
  #settle(
    target: StripTarget,
    velocity: StripVelocity | null,
    going: string | null = null,
    params?: SpringParams,
  ): void {
    this.#going = going
    if (this.#actions.animated()) {
      this.#motion.settle(target, velocity, params)
      this.#startTicking()
      return
    }
    this.#motion.jump(target)
    this.#draw()
    this.#rest()
  }

  #startTicking(): void {
    if (!this.#active || this.#tick !== null) return
    this.#last = this.#clock.now()
    this.#tick = this.#clock.requestFrame(() => this.#step())
  }

  #stopTicking(): void {
    if (this.#tick === null) return
    this.#clock.cancelFrame(this.#tick)
    this.#tick = null
  }

  #step(): void {
    this.#tick = null
    if (!this.#active) return
    const now = this.#clock.now()
    const limit = this.#arrival ? ARRIVAL_STEP_MS : MAX_STEP_MS
    const dtMs = Math.min(limit, Math.max(0, now - this.#last))
    this.#last = now
    const changing = !this.#motion.morph.resting
    const settling = this.#motion.step(dtMs)
    // Another look's cards are further apart: a finger keeps the strip where it has pulled it.
    if (changing) this.#regrip()
    const scrolling = this.#rearrange?.step(dtMs) ?? false
    this.#draw()
    // Landing a flick closes a window; its render may leave the phone or start ticking.
    this.#landFlicks()
    if (!this.#active) return
    if (settling || scrolling || !this.#motion.resting) {
      this.#startTicking()
      return
    }
    this.#rest()
  }

  /** The strip came to rest: the app it settled on comes to the front, out of the overview. */
  #rest(): void {
    if (this.#drag || !this.#active) return
    this.#arrival = null
    const id = this.#going
    if (id !== null) {
      this.#going = null
      const focus: WmCommand = { kind: WmCommandKind.Focus, id }
      this.#actions.run(this.#overview ? [focus, CLOSE_OVERVIEW] : [focus])
    }
    // Whoever measured a window while it was drawn as a card measures it again in its place.
    this.#actions.layoutApplied()
  }

  /** A flicked card out of sight asks its window to close. */
  #landFlicks(): void {
    let restored = false
    for (const [id, state] of Array.from(this.#flicked)) {
      if (state !== FlickState.Flying || !this.#motion.lifts.get(id)?.resting) continue
      this.#flicked.set(id, FlickState.Closing)
      this.#actions.run([{ kind: WmCommandKind.Close, id }])
      // Out of the overview, a window still there (a slow or declined close) is drawn in place.
      if (this.#overview) continue
      this.#unflick(id)
      restored = this.#motion.lifts.delete(id) || restored
    }
    if (restored) this.#draw()
  }

  #nearEdge(x: number): boolean {
    const width = this.#doc.documentElement?.clientWidth ?? 0
    return x < SwipeConst.EdgeGuardPx || (width > 0 && x > width - SwipeConst.EdgeGuardPx)
  }

  /** Stops the strip where it is drawn for a new press, measured from where it was heading. */
  #grab(kind: DragKindValue, id: string | null): Drag {
    const slot = Math.round(this.#motion.slot.target)
    this.#going = null
    this.#motion.hold()
    const drag: Drag = { kind, slot, baseX: 0, baseY: 0, dx: 0, dy: 0, id }
    this.#drag = drag
    return drag
  }

  #handleGestures(): GestureHandler {
    return {
      press: (event) => this.#pressHandle(event),
      // The strip follows the finger on both axes at once, so neither is picked.
      start: () => this.#standInPlace(),
      move: (dx, dy) => this.#moveHandle(dx, dy),
      end: (end) => this.#endHandle(end),
    }
  }

  #pressHandle(event: PointerEvent): boolean {
    const cards = this.#cards
    if (!this.#active || this.#overview || !cards || this.#order.length === 0) return false
    if (this.#nearEdge(event.clientX)) return false
    const drag = this.#grab(DragKind.Handle, null)
    const origin = cards.handleOrigin(this.#motion.pose, drag.slot, this.#lastSlot)
    drag.baseX = origin.x
    drag.baseY = origin.y
    return true
  }

  #moveHandle(dx: number, dy: number): void {
    const drag = this.#drag
    const cards = this.#cards
    if (drag?.kind !== DragKind.Handle || !cards) return
    drag.dx = dx
    drag.dy = dy
    const { baseX, baseY, slot } = drag
    const pose = cards.handlePose(baseX + dx, baseY + dy, slot, this.#lastSlot)
    this.#jumpPose(pose)
    this.#draw()
  }

  #endHandle(end: GestureEnd): void {
    const drag = this.#drag
    const cards = this.#cards
    if (drag?.kind !== DragKind.Handle || !cards) return
    this.#drag = null
    if (end.kind !== GestureEndKind.Release) {
      // A tap that caught a switch midway finishes on the nearer app; one that caught a new window,
      // or an abandoned press or drag, decides nothing and returns to the front app.
      const decides = end.kind === GestureEndKind.Tap && !this.#arrival
      const nearer = snapSlot(this.#motion.slot.value, 0, this.#order.length)
      this.#switchTo(decides ? nearer : this.#appRest.slot, null)
      return
    }
    const release: SwipeRelease = {
      ...end.release,
      dx: drag.baseX + end.release.dx,
      dy: drag.baseY + end.release.dy,
    }
    const velocity = cards.handleVelocity(release, this.#motion.pose)
    if (opensOverview(release, cards.box.height, cards.handleTravel)) {
      // The overview settles on the app's card from here, at the finger's speed.
      this.#settle({ progress: 1, slot: drag.slot }, velocity)
      this.#openOverview(this.#order[drag.slot] ?? null)
      return
    }
    const landing = snapSlot(this.#motion.slot.value, velocity.slot, this.#order.length)
    // A swipe goes to the next app and no further, however hard it was thrown.
    const slot = Math.min(Math.max(landing, drag.slot - 1), drag.slot + 1)
    this.#switchTo(slot, velocity)
  }

  /** Settles on the app in `slot`, which comes to the front once the strip rests on it. */
  #switchTo(slot: number, velocity: StripVelocity | null): void {
    const id = this.#order[slot]
    const target = { progress: 0, slot }
    if (id === undefined || id === this.#recent[0]) {
      this.#settle(target, velocity)
      return
    }
    this.#settle(target, velocity, id, SpringPreset.AppSwitch)
  }

  /** Opens the overview on app `id` (`null`: the one in front), bringing it to the front. */
  #openOverview(id: string | null): void {
    this.#going = null
    const switching = id !== null && id !== this.#recent[0]
    const focus: readonly WmCommand[] = switching ? [{ kind: WmCommandKind.Focus, id }] : []
    this.#actions.run(focus.concat(OPEN_OVERVIEW))
  }

  #jumpPose(pose: HandlePose): void {
    this.#motion.progress.jump(pose.progress)
    this.#motion.slot.jump(pose.slot)
    this.#motion.y.jump(pose.y)
  }

  #deckGestures(): GestureHandler {
    return {
      press: (event) => this.#pressDeck(event),
      start: (axis) => this.#startDeck(axis),
      hold: (clientX, clientY) => this.#pickUp(clientX, clientY),
      move: (dx, dy) => this.#moveDeck(dx, dy),
      end: (end) => this.#endDeck(end),
    }
  }

  #pressDeck(event: PointerEvent): boolean {
    if (!this.#overview || !this.#app || this.#nearEdge(event.clientX)) return false
    const target = this.#deck.target(event.target)
    this.#grab(DragKind.Press, target.kind === DeckTargetKind.Card ? target.id : null)
    return true
  }

  #startDeck(axis: GestureAxisValue): void {
    const drag = this.#drag
    const cards = this.#cards
    if (drag?.kind !== DragKind.Press || !cards) return
    if (axis === GestureAxis.X) {
      drag.kind = DragKind.Pan
      this.#gripStrip(drag, cards)
      return
    }
    drag.kind = drag.id === null ? DragKind.Nudge : DragKind.Lift
    const lift = drag.id === null ? this.#motion.y : this.#motion.lifts.of(drag.id)
    lift.retarget(lift.value, 0)
    drag.baseY = unrubberClamp(lift.value, freeUp(drag.kind), 0, cards.box.height)
  }

  /** A card pressed until now is picked up at the finger, to change its place in the strip. */
  #pickUp(clientX: number, clientY: number): boolean {
    const drag = this.#drag
    const cards = this.#cards
    if (drag?.kind !== DragKind.Press || drag.id === null || !cards) return false
    const { box } = cards
    const glass = this.#deck.element.getBoundingClientRect()
    drag.kind = DragKind.Held
    this.#rearrange = new Rearrange(this.#motion, {
      cards,
      order: this.#order,
      id: drag.id,
      finger: {
        x: clientX - glass.left - box.x - box.width / 2,
        y: clientY - glass.top - box.y - box.height / 2,
      },
      animated: this.#actions.animated(),
    })
    this.#deck.rearranging = true
    this.#startTicking()
    return true
  }

  #moveDeck(dx: number, dy: number): void {
    const drag = this.#drag
    const cards = this.#cards
    if (!drag || !cards) return
    drag.dx = dx
    drag.dy = dy
    if (this.#rearrange) {
      this.#rearrange.move(dx, dy)
      this.#startTicking()
      return
    }
    if (drag.kind === DragKind.Pan) {
      const pitch = cards.pitch(this.#motion.pose)
      const max = this.#order.length * pitch
      const x = rubberClamp(drag.slot * pitch - dx, 0, max, cards.box.width)
      this.#motion.slot.jump(x / pitch)
    }
    const y = rubberClamp(drag.baseY + dy, freeUp(drag.kind), 0, cards.box.height)
    if (drag.kind === DragKind.Lift) this.#motion.lifts.of(drag.id!).jump(y)
    if (drag.kind === DragKind.Nudge) this.#motion.y.jump(y)
    this.#draw()
  }

  #endDeck(end: GestureEnd): void {
    const drag = this.#drag
    const cards = this.#cards
    if (!drag || !cards) return
    const release = end.kind === GestureEndKind.Release ? end.release : null
    if (drag.kind === DragKind.Held) {
      if (release) this.#drop(release.velocity.x)
      else this.#putBack()
      return
    }
    this.#drag = null
    if (!this.#overview) return
    // A flick may close its window at once, without motion: snap on the strip that is left.
    if (drag.kind === DragKind.Lift) this.#releaseLift(drag.id!, release, cards.box)
    const pitch = cards.pitch(this.#motion.pose)
    const slotSpeed = release && drag.kind === DragKind.Pan ? -release.velocity.x / pitch : 0
    const ySpeed = release && drag.kind === DragKind.Nudge ? release.velocity.y : 0
    const slot = snapSlot(this.#motion.slot.value, slotSpeed, this.#order.length + 1)
    this.#settle({ progress: 1, slot }, { progress: 0, slot: slotSpeed, y: ySpeed })
  }

  /** The held card lands in the slot it was dragged to, and the engine hears its new place once. */
  #drop(speed: number): void {
    // Windows that came or went since the last frame may be its neighbours, or the card itself.
    this.#actions.run(NO_COMMANDS)
    const held = this.#rearrange
    if (!held) return
    const { id, order } = held
    const slot = order.indexOf(id)
    const moved = !sameIds(order, this.#order)
    this.#drag = null
    held.drop(speed)
    this.#letGo()
    this.#order = order
    this.#settle({ progress: 1, slot }, null)
    if (!moved) return
    this.#actions.run([{ kind: WmCommandKind.Place, id, to: standing(order, slot) }])
  }

  /** An abandoned hold changes nothing: the card and the strip return to where they were. */
  #putBack(): void {
    const held = this.#rearrange
    const drag = this.#drag
    if (!held || !drag) return
    // Whoever ends the hold, the rest of the press does nothing.
    this.#drag = null
    this.#deckSensor.cancel()
    held.putBack(this.#order)
    this.#letGo()
    this.#settle({ progress: 1, slot: drag.slot }, null)
  }

  #letGo(): void {
    this.#rearrange = null
    this.#deck.rearranging = false
  }

  /**
   * A card flicked or dragged up far enough flies off and closes; others drop back, as
   * does an abandoned lift (no `release`).
   */
  #releaseLift(id: string, release: SwipeRelease | null, box: WindowRect): void {
    const lift = this.#motion.lifts.of(id)
    if (!release) {
      lift.retarget(0, 0)
      return
    }
    const speed = release.velocity.y * MS_PER_SECOND
    const travelled = { ...release, dy: lift.value }
    if (!closesCard(travelled, box.height * CLOSE_SHARE)) {
      lift.retarget(0, speed)
      return
    }
    lift.retarget(-(box.y + box.height), Math.min(0, speed))
    this.#flick(id)
    if (this.#actions.animated()) return
    lift.jump(lift.target)
    this.#landFlicks()
  }

  #onDeckClick(event: MouseEvent): void {
    // A tap's click follows its press; a key or a screen reader may click under a finger's drag.
    if (!this.#overview || this.#drag) return
    const target = this.#deck.target(event.target)
    if (target.kind === DeckTargetKind.Card) {
      this.#pick(target.id)
      return
    }
    if (target.kind === DeckTargetKind.NewTerminal) {
      this.#newTerminal()
      return
    }
    this.#returnToFront()
  }

  /** Focus that moves to another card (Tab, a screen reader) pans the strip to it. */
  #onDeckFocus(event: FocusEvent): void {
    if (this.#focusingFront) return
    const target = this.#deck.target(event.target)
    if (target.kind === DeckTargetKind.Glass) return
    const isCard = target.kind === DeckTargetKind.Card
    this.#panTo(isCard ? this.#order.indexOf(target.id) : this.#order.length)
  }

  /** Settles the open overview on `slot`, unless a finger or a pick has the strip. */
  #panTo(slot: number): void {
    if (!this.#overview || this.#drag || this.#going !== null) return
    if (slot < 0 || slot === this.#motion.slot.target) return
    this.#settle({ progress: 1, slot }, null)
  }

  /** Zooms card `id` back to the app and focuses it there. */
  #pick(id: string): void {
    const slot = this.#order.indexOf(id)
    if (slot < 0) return
    this.#settle({ progress: 0, slot }, null, id, SpringPreset.AppSwitch)
  }

  /** Zooms into the front app, or the next one when the front card was flicked away. */
  #returnToFront(): void {
    const front = this.#frontCard
    if (front === undefined) {
      this.#actions.run([CLOSE_OVERVIEW])
      return
    }
    this.#pick(front)
  }

  /** The new window closes the overview as it opens; when none can, the strip returns to the app. */
  #newTerminal(): void {
    this.#actions.newTerminal()
    this.#actions.run([CLOSE_OVERVIEW])
  }
}
