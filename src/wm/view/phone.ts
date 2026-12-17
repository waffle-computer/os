import type { WindowRect } from '../contract'
import { WmCommandKind, type WmCommand } from '../engine/commands'
import type { OutputView, WmFrame } from '../engine/frame'
import { LayoutConst, sameRect } from '../engine/geometry'
import { DismissReason, OVERVIEW_LAYER } from '../engine/layers'
import { Presentation } from '../engine/model'
import type { FrameClock } from '../engine/output'
import {
  GestureEndKind,
  GestureSensor,
  type GestureEnd,
  type GestureHandler,
} from '../sensors/gesture'
import {
  classifyHandleRelease,
  closesCard,
  GestureAxis,
  HandleRelease,
  rubberband,
  rubberClamp,
  snapSlot,
  SwipeConst,
  type GestureAxisValue,
  type HandleReleaseValue,
  type SwipeRelease,
} from '../sensors/swipe'
import {
  cardScale,
  cardTransform,
  handleOrigin,
  handlePose,
  handleVelocity,
  isIdentity,
  placeCard,
  type CardPlacement,
  type StripPose,
} from './cards'
import { DeckTargetKind, OverviewDeck } from './deck'
import { SpringPreset, type SpringParams } from './spring'
import { GapSide, StripMotion, type StripTarget, type StripVelocity } from './strip'

/** What the phone view asks of the window manager. */
export interface PhoneActions {
  /** Runs commands through the engine and draws their frame before returning. */
  run(commands: readonly WmCommand[]): void
  newTerminal(): void
  /** The frame element drawn for window `id`. */
  frame(id: string): HTMLElement | undefined
  /** Whether motion plays (users who ask for reduced motion get none). */
  animated(): boolean
}

/** Animation frames and the time they run at, in ms. */
export interface PhoneClock extends FrameClock {
  now(): number
}

/** A dropped frame never advances the springs by more than this. */
const MAX_STEP_MS = 64
const MS_PER_SECOND = 1000

const DragKind = {
  /** Pressed, no axis yet. */
  Press: 'press',
  Handle: 'handle',
  /** Scrolls the overview strip. */
  Pan: 'pan',
  /** Lifts one card toward closing it. */
  Lift: 'lift',
  /** A vertical drag with nothing to lift moves the strip a little and springs back. */
  Nudge: 'nudge',
} as const

type DragKindValue = (typeof DragKind)[keyof typeof DragKind]

interface Drag {
  kind: DragKindValue
  /** Where the drag's deltas start from (px): an interrupted settle continues from its pose. */
  baseX: number
  baseY: number
  /** The card pressed, if any. */
  readonly id: string | null
}

/** A flicked card flies off; its window is asked to close once it is out of sight. */
const FlickState = {
  Flying: 'flying',
  Closing: 'closing',
} as const

type FlickStateValue = (typeof FlickState)[keyof typeof FlickState]

/** `data-wm-*` attributes on the window layer. */
const LayerAttr = {
  /** The overview is open: frames are cards and take no input. */
  Overview: 'data-wm-overview',
  /** Frames are drawn as cards right now. */
  Cards: 'data-wm-cards',
} as const

const END_SWIPE: WmCommand = { kind: WmCommandKind.EndInteraction }
const OPEN_OVERVIEW: WmCommand = { kind: WmCommandKind.OpenLayer, layer: OVERVIEW_LAYER }
const CLOSE_OVERVIEW: WmCommand = {
  kind: WmCommandKind.DismissLayer,
  id: OVERVIEW_LAYER.id,
  reason: DismissReason.Owner,
}

const EMPTY_IDS: readonly string[] = []

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => b[index] === id)
}

function clearPose(el: HTMLElement): void {
  el.style.scale = ''
  el.style.transform = ''
}

function hasOverview(frame: WmFrame): boolean {
  return frame.layers.some((layer) => layer.id === OVERVIEW_LAYER.id)
}

/**
 * Desktop mode on a phone: the home handle under the app, the overview of app cards, and the
 * spring-driven strip both draw. The engine owns which windows exist, their order and focus;
 * this view owns only the continuous motion between its discrete commands (`BeginSwipe`,
 * `OpenLayer`, `Focus`, `Close`, `DismissLayer`), so every gesture is interruptible and the
 * engine never solves per pointer move. Frames are drawn as cards with the CSS `scale` and
 * `transform` properties over their `translate` base position: composite-only motion.
 */
export class PhoneView {
  /** The home handle; the deck's glass follows it in the layer. */
  readonly handle: HTMLElement
  readonly #deck: OverviewDeck
  readonly #outputId: string
  readonly #doc: Document
  readonly #layer: HTMLElement
  readonly #actions: PhoneActions
  readonly #clock: PhoneClock
  readonly #motion = new StripMotion()
  readonly #handleSensor: GestureSensor
  readonly #deckSensor: GestureSensor
  /** Frames drawn with a card transform. */
  readonly #posed = new Set<string>()
  readonly #flicked = new Map<string, FlickStateValue>()
  #active = false
  #overview = false
  #cards = false
  #app: WindowRect | null = null
  /** Windows in strip order: least recently used first, the front app last. */
  #order: readonly string[] = EMPTY_IDS
  #drag: Drag | null = null
  /** The overview is giving focus to its front card, which must not move the strip. */
  #focusingFront = false
  /** Commands that run once the strip comes to rest. */
  #pending: readonly WmCommand[] | null = null
  #tick: number | null = null
  #last = 0

  constructor(
    layer: HTMLElement,
    outputId: string,
    actions: PhoneActions,
    clock: PhoneClock,
    signal: AbortSignal,
  ) {
    this.#doc = layer.ownerDocument
    this.#layer = layer
    this.#outputId = outputId
    this.#actions = actions
    this.#clock = clock
    const handle = this.#doc.createElement('div')
    handle.className = 'wos-home-handle'
    handle.setAttribute('aria-hidden', 'true')
    handle.hidden = true
    this.handle = handle
    this.#deck = new OverviewDeck(this.#doc)
    layer.append(handle, this.#deck.element)
    this.#handleSensor = new GestureSensor(handle, this.#handleGestures(), signal)
    this.#deckSensor = new GestureSensor(this.#deck.element, this.#deckGestures(), signal)
    this.#deck.element.addEventListener('click', (event) => this.#onDeckClick(event), { signal })
    this.#deck.element.addEventListener('focusin', (event) => this.#onDeckFocus(event), { signal })
    signal.addEventListener('abort', () => this.#stopTicking(), { once: true })
  }

  /** Whether the frame for `id` is drawn as a card (it then leaves without an exit fade). */
  posed(id: string): boolean {
    return this.#posed.has(id)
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

  /** Opens the overview, or returns from it to the front app. */
  toggle(): boolean {
    if (!this.#active) return false
    if (this.#overview) {
      // A strip drag still under the finger would take the return back when it lets go.
      this.#deckSensor.cancel()
      this.#returnToFront()
      return true
    }
    this.#handleSensor.cancel()
    this.#pending = null
    this.#actions.run([OPEN_OVERVIEW, END_SWIPE])
    return true
  }

  /** Draws `output` after its frames were written. */
  render(frame: WmFrame, output: OutputView): void {
    const app = output.appRect
    if (output.presentation !== Presentation.Single || !app) {
      this.#deactivate()
      return
    }
    const wasActive = this.#active
    this.#active = true
    const overview = hasOverview(frame)
    const opened = overview && !this.#overview
    const closed = !overview && this.#overview
    this.#overview = overview
    const order = output.recentIds.toReversed()
    this.#layOut(app)
    this.#deck.sync(order, (id) => frame.windows.get(id)?.label ?? id)
    this.#reorder(order, wasActive)
    this.#suspend(overview)
    if (opened) this.#opened()
    if (closed) this.#closed()
    this.handle.hidden = overview || order.length === 0
    this.#deck.visible = overview
    this.#layer.toggleAttribute(LayerAttr.Overview, overview)
    this.#draw()
    if (opened) this.#focusFront()
    if (!this.#motion.resting) this.#startTicking()
  }

  get #front(): number {
    return Math.max(0, this.#order.length - 1)
  }

  get #appRest(): StripTarget {
    return { progress: 0, slot: this.#front }
  }

  /** The card the overview opens on and returns to: the front app's, unless it was flicked. */
  get #frontCard(): string | undefined {
    return this.#order.findLast((id) => !this.#flicked.has(id))
  }

  /** Nothing is moving the strip on purpose: it shows the engine's front app. */
  get #idle(): boolean {
    return !this.#overview && this.#drag === null && this.#pending === null
  }

  #layOut(app: WindowRect): void {
    const prev = this.#app
    this.#app = app
    this.#deck.layOut(app)
    if (prev && sameRect(prev, app)) return
    const { style } = this.handle
    style.left = `${app.x}px`
    style.top = `${app.y + app.height}px`
    style.width = `${app.width}px`
    style.height = `${LayoutConst.HomeHandlePx}px`
  }

  /**
   * Follows a new window order. At rest the strip shows the front app; while it moves, the card
   * it is centred on stays centred, and a removed card's neighbours slide into its place.
   */
  #reorder(order: readonly string[], wasActive: boolean): void {
    const prev = this.#order
    this.#order = order
    if (!wasActive) {
      this.#motion.jump(this.#appRest)
      return
    }
    if (sameIds(prev, order)) return
    this.#forget(new Set(order))
    if (this.#idle) {
      this.#motion.jump(this.#appRest)
      return
    }
    const centred = Math.round(this.#motion.slot.target)
    const anchor = prev[centred]
    const removed = prev.findIndex((id) => !order.includes(id))
    const kept = anchor === undefined || order.includes(anchor)
    const shift =
      anchor === undefined ? order.length - prev.length : order.indexOf(anchor) - centred
    this.#motion.shift(kept ? shift : 0)
    if (removed >= 0 && this.#actions.animated() && this.#app) {
      const side = kept && shift < 0 ? GapSide.Before : GapSide.After
      this.#motion.closeGap(removed, side, this.#motion.pitch(this.#app.width))
    }
    const last = kept ? order.length : this.#front
    if (this.#motion.slot.target <= last) return
    if (this.#actions.animated()) this.#motion.slot.retarget(last)
    else this.#motion.slot.jump(last)
  }

  /** Drops what was kept for windows that are gone. */
  #forget(live: ReadonlySet<string>): void {
    for (const id of Array.from(this.#posed)) {
      if (!live.has(id)) this.#posed.delete(id)
    }
    for (const id of Array.from(this.#flicked.keys())) {
      if (!live.has(id)) this.#flicked.delete(id)
    }
    for (const id of Array.from(this.#motion.lifts.keys())) {
      if (!live.has(id)) this.#motion.lifts.delete(id)
    }
  }

  /** Windows take no input while they are cards. */
  #suspend(overview: boolean): void {
    for (const id of this.#order) {
      const el = this.#actions.frame(id)
      if (el && el.inert !== overview) el.inert = overview
    }
  }

  #opened(): void {
    this.#dropLifts()
    if (this.#motion.progress.target === 1) return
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
    for (const id of Array.from(this.#motion.lifts.keys())) {
      if (this.#flicked.get(id) === FlickState.Flying) continue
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
    this.#focusingFront = true
    this.#deck.focus(this.#frontCard ?? null)
    this.#focusingFront = false
  }

  #deactivate(): void {
    if (!this.#active) return
    this.#active = false
    this.#drag = null
    this.#pending = null
    this.#handleSensor.cancel()
    this.#deckSensor.cancel()
    this.#stopTicking()
    for (const id of this.#order) {
      const el = this.#actions.frame(id)
      if (!el) continue
      el.inert = false
      clearPose(el)
    }
    this.#posed.clear()
    for (const id of Array.from(this.#flicked.keys())) this.#unflick(id)
    this.#motion.lifts.clear()
    this.#order = EMPTY_IDS
    this.#overview = false
    this.#motion.jump({ progress: 0, slot: 0 })
    this.handle.hidden = true
    this.#deck.visible = false
    this.#layer.removeAttribute(LayerAttr.Overview)
    this.#markCards(false)
  }

  #draw(): void {
    const app = this.#app
    if (!this.#active || !app) return
    const pose = this.#motion.pose
    for (const [slot, id] of this.#order.entries()) {
      const card = this.#place(app, pose, slot, this.#motion.liftOf(id))
      this.#poseFrame(id, card)
      if (this.#overview) this.#deck.draw(id, card)
    }
    if (this.#overview) this.#deck.draw(null, this.#place(app, pose, this.#order.length, 0))
    this.#markCards(this.#overview || this.#posed.size > 0)
  }

  #place(app: WindowRect, pose: StripPose, slot: number, lift: number): CardPlacement {
    const card = placeCard(app, pose, slot, lift)
    const gap = this.#motion.gapOffset(slot)
    return gap === 0 ? card : { ...card, x: card.x + gap }
  }

  #poseFrame(id: string, card: CardPlacement): void {
    const el = this.#actions.frame(id)
    if (!el) return
    // A hidden frame is posed again when it shows, in the same render.
    if (el.hidden || isIdentity(card)) {
      if (this.#posed.delete(id)) clearPose(el)
      return
    }
    el.style.scale = String(card.scale)
    el.style.transform = cardTransform(card)
    this.#posed.add(id)
  }

  /** Moving frames get their own compositor layers only while they are cards. */
  #markCards(cards: boolean): void {
    if (this.#cards === cards) return
    this.#cards = cards
    this.#layer.toggleAttribute(LayerAttr.Cards, cards)
  }

  /** Heads for `target`, then runs `pending`; without motion both happen at once. */
  #settle(
    target: StripTarget,
    velocity: StripVelocity | null,
    pending: readonly WmCommand[] | null = null,
    params?: SpringParams,
  ): void {
    this.#pending = pending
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
    if (this.#tick !== null) return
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
    const moving = this.#motion.step(Math.min(MAX_STEP_MS, Math.max(0, now - this.#last)))
    this.#last = now
    this.#draw()
    // Landing a flick closes a window; its render may leave the phone or start ticking.
    this.#landFlicks()
    if (!this.#active) return
    if (moving || !this.#motion.resting) {
      this.#startTicking()
      return
    }
    this.#rest()
  }

  /** The strip came to rest: what the gesture decided happens now. */
  #rest(): void {
    const pending = this.#pending
    if (!pending || this.#drag) return
    this.#pending = null
    this.#actions.run(pending)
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

  /** Stops the strip where it is drawn for a new press. */
  #grab(kind: DragKindValue, id: string | null): Drag {
    this.#pending = null
    this.#motion.hold()
    const drag: Drag = { kind, baseX: 0, baseY: 0, id }
    this.#drag = drag
    return drag
  }

  #handleGestures(): GestureHandler {
    return {
      press: (event) => this.#pressHandle(event),
      start: () => this.#actions.run([{ kind: WmCommandKind.BeginSwipe, output: this.#outputId }]),
      move: (dx, dy) => this.#moveHandle(dx, dy),
      end: (end) => this.#endHandle(end),
    }
  }

  #pressHandle(event: PointerEvent): boolean {
    const app = this.#app
    if (!this.#active || this.#overview || !app || this.#order.length === 0) return false
    if (this.#nearEdge(event.clientX)) return false
    const drag = this.#grab(DragKind.Handle, null)
    const origin = handleOrigin(this.#motion.pose, app, this.#front)
    drag.baseX = origin.x
    drag.baseY = origin.y
    return true
  }

  #moveHandle(dx: number, dy: number): void {
    const drag = this.#drag
    const app = this.#app
    if (drag?.kind !== DragKind.Handle || !app) return
    const adjacent = this.#order.length > 1
    this.#jumpPose(handlePose(drag.baseX + dx, drag.baseY + dy, app, this.#front, adjacent))
    this.#draw()
  }

  #endHandle(end: GestureEnd): void {
    const drag = this.#drag
    const app = this.#app
    if (drag?.kind !== DragKind.Handle || !app) return
    this.#drag = null
    if (end.kind !== GestureEndKind.Release) {
      // A tap that caught a switch midway finishes on the nearer app; an abandoned press or
      // drag decides nothing and returns to the engine's front app.
      const switching = Math.round(this.#motion.slot.value) < this.#front
      const nearer = end.kind === GestureEndKind.Tap && switching
      this.#finishHandle(nearer ? HandleRelease.Adjacent : HandleRelease.Back, null)
      return
    }
    const release: SwipeRelease = {
      ...end.release,
      dx: drag.baseX + end.release.dx,
      dy: drag.baseY + end.release.dy,
    }
    const velocity = handleVelocity(release, app, this.#motion.progress.value)
    this.#finishHandle(classifyHandleRelease(release, app.width, app.height), velocity)
  }

  #finishHandle(decision: HandleReleaseValue, velocity: StripVelocity | null): void {
    if (decision === HandleRelease.Overview) {
      const slot = snapSlot(this.#motion.slot.value, velocity?.slot ?? 0, this.#order.length)
      this.#settle({ progress: 1, slot }, velocity)
      this.#actions.run([OPEN_OVERVIEW, END_SWIPE])
      return
    }
    const previous = this.#order.at(-2)
    if (decision === HandleRelease.Adjacent && previous !== undefined) {
      const focus: WmCommand = { kind: WmCommandKind.Focus, id: previous }
      const target = { progress: 0, slot: this.#front - 1 }
      this.#settle(target, velocity, [focus, END_SWIPE], SpringPreset.AppSwitch)
      return
    }
    this.#settle(this.#appRest, velocity, [END_SWIPE])
  }

  #jumpPose(pose: StripPose): void {
    this.#motion.progress.jump(pose.progress)
    this.#motion.slot.jump(pose.slot)
    this.#motion.y.jump(pose.y)
  }

  #deckGestures(): GestureHandler {
    return {
      press: (event) => this.#pressDeck(event),
      start: (axis) => this.#startDeck(axis),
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
    const app = this.#app
    if (drag?.kind !== DragKind.Press || !app) return
    if (axis === GestureAxis.X) {
      drag.kind = DragKind.Pan
      drag.baseX = this.#motion.slot.value * this.#motion.pitch(app.width)
      return
    }
    const liftable = drag.id !== null && !this.#flicked.has(drag.id)
    drag.kind = liftable ? DragKind.Lift : DragKind.Nudge
    const lift = liftable ? this.#motion.lift(drag.id!) : this.#motion.y
    lift.retarget(lift.value, 0)
    drag.baseY = lift.value
  }

  #moveDeck(dx: number, dy: number): void {
    const drag = this.#drag
    const app = this.#app
    if (!drag || !app) return
    if (drag.kind === DragKind.Pan) {
      const pitch = this.#motion.pitch(app.width)
      const max = this.#order.length * pitch
      this.#motion.slot.jump(rubberClamp(drag.baseX - dx, 0, max, app.width) / pitch)
    }
    const y = drag.baseY + dy
    if (drag.kind === DragKind.Lift) {
      this.#motion.lift(drag.id!).jump(y < 0 ? y : rubberband(y, app.height))
    }
    if (drag.kind === DragKind.Nudge) this.#motion.y.jump(rubberband(y, app.height))
    this.#draw()
  }

  #endDeck(end: GestureEnd): void {
    const drag = this.#drag
    const app = this.#app
    if (!drag || !app) return
    this.#drag = null
    if (!this.#overview) return
    const release = end.kind === GestureEndKind.Release ? end.release : null
    // A flick may close its window at once, without motion: snap on the strip that is left.
    if (drag.kind === DragKind.Lift) this.#releaseLift(drag.id!, release, app)
    const pitch = this.#motion.pitch(app.width)
    const slotSpeed = release && drag.kind === DragKind.Pan ? -release.velocity.x / pitch : 0
    const ySpeed = release && drag.kind === DragKind.Nudge ? release.velocity.y : 0
    const slot = snapSlot(this.#motion.slot.value, slotSpeed, this.#order.length + 1)
    this.#settle({ progress: 1, slot }, { progress: 0, slot: slotSpeed, y: ySpeed })
  }

  /**
   * A card flicked or dragged past half its height flies off and closes; others drop back, as
   * does an abandoned lift (no `release`).
   */
  #releaseLift(id: string, release: SwipeRelease | null, app: WindowRect): void {
    const lift = this.#motion.lift(id)
    if (!release) {
      lift.retarget(0, 0)
      return
    }
    const speed = release.velocity.y * MS_PER_SECOND
    const height = app.height * cardScale(this.#motion.progress.value)
    const travelled = { ...release, dy: lift.value }
    if (!closesCard(travelled, height)) {
      lift.retarget(0, speed)
      return
    }
    lift.retarget(-(app.y + app.height), Math.min(0, speed))
    this.#flick(id)
    if (this.#actions.animated()) return
    lift.jump(lift.target)
    this.#landFlicks()
  }

  #onDeckClick(event: MouseEvent): void {
    if (!this.#overview) return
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
    if (this.#focusingFront || !this.#overview || this.#drag || this.#pending) return
    const target = this.#deck.target(event.target)
    if (target.kind === DeckTargetKind.Glass) return
    const isCard = target.kind === DeckTargetKind.Card
    const slot = isCard ? this.#order.indexOf(target.id) : this.#order.length
    if (slot < 0 || slot === this.#motion.slot.target) return
    this.#settle({ progress: 1, slot }, null)
  }

  /** Zooms card `id` back to the app and focuses it there. */
  #pick(id: string): void {
    const slot = this.#order.indexOf(id)
    if (slot < 0 || this.#flicked.has(id)) return
    const focus: WmCommand = { kind: WmCommandKind.Focus, id }
    this.#settle({ progress: 0, slot }, null, [focus, CLOSE_OVERVIEW], SpringPreset.AppSwitch)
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

  #newTerminal(): void {
    this.#pending = null
    this.#motion.jump(this.#appRest)
    this.#actions.run([CLOSE_OVERVIEW])
    this.#actions.newTerminal()
  }
}
