import { expect } from 'bun:test'
import {
  DEFAULT_CARD_LOOK,
  DestinationKind,
  Direction,
  LayerKind,
  MAIN_OUTPUT,
  WmCommandKind,
  type CardLookValue,
  type WmCommand,
} from '../../../src/wm'
import { CardConst, CardLayout } from '../../../src/wm/view/cards'
import { FakeEvent, type FakeElement, type FakeEventInit } from './fake-dom'
import { addTerminal, createViews, MOBILE_VIEWPORT, type ViewHarness } from './harness'

export const HANDLE_Y = MOBILE_VIEWPORT.height - 10
export const MID_X = MOBILE_VIEWPORT.width / 2
const STEP_MS = 50
/** From one app to the one beside it, while apps fill the screen. */
export const APP_PITCH = MOBILE_VIEWPORT.width + CardConst.GapPx
const BOX = { x: 0, y: 0, width: MOBILE_VIEWPORT.width, height: MOBILE_VIEWPORT.height }
/** The overview at rest with the card in slot 0 in the middle. */
const OVERVIEW = { progress: 1, zoom: 0, morph: 1, slot: 0, y: 0 }

/** Where the harness draws cards in `look`. */
export function cardsOf(look: CardLookValue = DEFAULT_CARD_LOOK): CardLayout {
  return new CardLayout(BOX, look)
}

/** The size of the cards in the overview. */
export const CARD_SCALE = cardsOf().pickerScale

/** How far right of the middle the card `slots` places along is, with the overview at rest. */
export function cardX(slots: number, look?: CardLookValue): number {
  return cardsOf(look).place(OVERVIEW, slots).x
}

interface Point {
  readonly x: number
  readonly y: number
}

export function phone(...ids: string[]): ViewHarness {
  const h = createViews({ viewport: MOBILE_VIEWPORT })
  for (const id of ids) h.mount(addTerminal(id))
  return h
}

export function find(h: ViewHarness, className: string): FakeElement {
  return h.root.findFirst((el) => el.classList.contains(className))!
}

export function card(h: ViewHarness, id: string): FakeElement {
  return find(h, 'wos-overview').findFirst((el) => el.dataset.cardId === id)!
}

export function overviewOpen(h: ViewHarness): boolean {
  return h.engine.layers.some((layer) => layer.kind === LayerKind.Overview)
}

export function pointer(
  type: string,
  at: Point,
  time: number,
  init: FakeEventInit = {},
): FakeEvent {
  return new FakeEvent(type, {
    pointerId: 7,
    pointerType: 'touch',
    clientX: at.x,
    clientY: at.y,
    timeStamp: time,
    ...init,
  })
}

/** Presses `target` at `from`, moves in even steps to `to` over `ms`, and lifts there. */
export function swipe(
  h: ViewHarness,
  target: FakeElement,
  from: Point,
  to: Point,
  ms: number,
): void {
  let time = 1000
  target.dispatchEvent(pointer('pointerdown', from, time))
  const steps = Math.max(1, Math.round(ms / STEP_MS))
  for (let i = 1; i <= steps; i++) {
    const at = {
      x: from.x + ((to.x - from.x) * i) / steps,
      y: from.y + ((to.y - from.y) * i) / steps,
    }
    time += ms / steps
    h.doc.body.dispatchEvent(pointer('pointermove', at, time))
  }
  h.doc.body.dispatchEvent(pointer('pointerup', to, time))
}

export function escape(h: ViewHarness): { down: FakeEvent; up: FakeEvent } {
  const target = h.doc.activeElement ?? h.doc.body
  const down = new FakeEvent('keydown', { key: 'Escape', code: 'Escape' })
  target.dispatchEvent(down)
  const up = new FakeEvent('keyup', { key: 'Escape', code: 'Escape' })
  target.dispatchEvent(up)
  return { down, up }
}

/** Presses `target` at `from` and drags it to `to` without letting go. */
export function hold(
  h: ViewHarness,
  target: FakeElement,
  from: Point,
  to: Point,
  init: FakeEventInit = {},
): void {
  target.dispatchEvent(pointer('pointerdown', from, 0, init))
  h.doc.body.dispatchEvent(pointer('pointermove', to, 500, init))
}

/** A press this close to a side of the screen is not the browser's yet. */
const REACH_PX = 24

/** The point of card `id` nearest its middle that a finger can press. */
export function middleOf(h: ViewHarness, id: string): Point {
  const x = Math.max(REACH_PX, MID_X + offset(h, id))
  return { x: Math.min(x, MOBILE_VIEWPORT.width - REACH_PX), y: 400 }
}

/** Presses card `id` at `at` until the hold picks it up. */
export function pickUp(h: ViewHarness, id: string, at: Point = middleOf(h, id)): void {
  card(h, id).dispatchEvent(pointer('pointerdown', at, 0))
  h.doc.defaultView.runTimers()
  // It is picked up in one frame, and drawn so from the next.
  step(h)
  step(h)
}

/** Moves the finger to `at` without letting go. */
export function drag(h: ViewHarness, at: Point, time = 1000): void {
  h.doc.body.dispatchEvent(pointer('pointermove', at, time))
}

/** Lifts the pointer at `at`, long after its last move: no speed is left in it. */
export function lift(h: ViewHarness, at: Point, init: FakeEventInit = {}): void {
  h.doc.body.dispatchEvent(pointer('pointerup', at, 1500, init))
}

/** Presses the handle and drags it to `to` without letting go. */
export function holdHandle(h: ViewHarness, to: Point, init: FakeEventInit = {}): void {
  hold(h, find(h, 'wos-home-handle'), { x: MID_X, y: HANDLE_Y }, to, init)
}

export function chord(h: ViewHarness, code: string): FakeEvent {
  const event = new FakeEvent('keydown', { altKey: true, shiftKey: true, code, key: 'O' })
  h.doc.body.dispatchEvent(event)
  h.doc.body.dispatchEvent(new FakeEvent('keyup', { altKey: true, shiftKey: true, code }))
  return event
}

/** Advances the motion clock until nothing is scheduled. */
export function settle(h: ViewHarness): void {
  for (let i = 0; i < 600 && h.clock.pending > 0; i++) {
    step(h)
  }
  expect(h.clock.pending).toBe(0)
}

/** Advances the motion clock by one frame. */
export function step(h: ViewHarness): void {
  h.time += 16
  h.clock.tick()
}

/** The windows drawn on the screen, in strip order. */
export function visible(h: ViewHarness): string[] {
  return h.engine.windowIds.filter((id) => !h.frameOf(id).hidden)
}

/**
 * How far right of and below the screen's middle the window `id` is drawn, in px. The overview also
 * places the cards that are out of view.
 */
function drawnAt(h: ViewHarness, id: string): Point {
  const { transform, scale } = (overviewOpen(h) ? card(h, id) : h.frameOf(id)).style
  if (!transform) return { x: 0, y: 0 }
  const [x, y] = transform.slice('translate('.length).split(', ').map(Number.parseFloat)
  return { x: x! * Number(scale), y: y! * Number(scale) }
}

/** How far right of the screen's middle the window `id` is drawn, in px. */
export function offset(h: ViewHarness, id: string): number {
  return drawnAt(h, id).x
}

/** Where every window in the strip is drawn, as `offset` has it. */
export function offsets(h: ViewHarness): Map<string, number> {
  return new Map(h.engine.windowIds.map((id) => [id, offset(h, id)]))
}

/** Every window of `before` that is still there is drawn where it was. */
export function expectDrawnAt(h: ViewHarness, before: ReadonlyMap<string, number>): void {
  const still = Array.from(offsets(h)).filter(([id]) => before.has(id))
  for (const [id, x] of still) expect(x).toBeCloseTo(before.get(id)!, 6)
}

/** The window whose card is in the middle of the screen, if one is. */
export function centred(h: ViewHarness): string | undefined {
  return visible(h).find((id) => Math.abs(offset(h, id)) < 1)
}

/** The overview's buttons in document order, which is the order focus moves in. */
export function focusOrder(h: ViewHarness): string[] {
  const buttons = find(h, 'wos-overview').children.filter((el) => el.tagName === 'BUTTON')
  return buttons.map((el) => el.dataset.cardId ?? '+')
}

/** Swipes the handle sideways, from the middle of the screen. */
export function swipeSideways(h: ViewHarness, dx: number, ms = 1000): void {
  const from = { x: MID_X - dx / 2, y: HANDLE_Y }
  swipe(h, find(h, 'wos-home-handle'), from, { x: from.x + dx, y: HANDLE_Y }, ms)
}

export function focus(h: ViewHarness, id: string): void {
  h.engine.run([{ kind: WmCommandKind.Focus, id }])
  h.engine.frame.flush()
}

export function remove(h: ViewHarness, id: string): void {
  h.engine.run([{ kind: WmCommandKind.RemoveWindow, id }])
  h.engine.frame.flush()
}

/** Brings window `id` back from another output to its place before `next`. */
export function comeBack(id: string, next: string): WmCommand[] {
  const to = { kind: DestinationKind.Beside, windowId: next, side: Direction.Left }
  return [
    { kind: WmCommandKind.MoveToOutput, windowId: id, output: MAIN_OUTPUT },
    { kind: WmCommandKind.Place, id, to },
  ]
}

/** Runs `commands` as one engine run, so the views see all they changed in one frame. */
export function batch(h: ViewHarness, ...commands: WmCommand[]): void {
  for (const command of commands) {
    if (command.kind !== WmCommandKind.AddWindow) continue
    h.views.registerMount(command.id, h.doc.createElement('div') as unknown as HTMLElement)
  }
  h.engine.run(commands)
  h.engine.frame.flush()
}

/** Closes each window as soon as it is asked to. */
export function closeWhenAsked(h: ViewHarness): void {
  const flush = h.onEffect
  h.onEffect = (name) => {
    flush?.(name)
    if (name !== 'closeRequested') return
    h.engine.run([{ kind: WmCommandKind.RemoveWindow, id: h.log.closes.at(-1)! }])
  }
}

/** The overview is closed and `id` fills the screen alone, drawn as itself. */
export function expectApp(h: ViewHarness, id: string): void {
  expect(overviewOpen(h)).toBe(false)
  expect(h.engine.focusedId).toBe(id)
  expect(visible(h)).toEqual([id])
  expect(h.frameOf(id).style.scale ?? '').toBe('')
}

/** A phone with motion on and the overview open at rest. */
export function animatedOverview(...ids: string[]): ViewHarness {
  const h = phone(...ids)
  h.doc.defaultView.prefersReducedMotion = false
  h.views.toggleOverview()
  settle(h)
  return h
}

/** How far below the screen's middle the window `id` is drawn, in px. */
export function offsetY(h: ViewHarness, id: string): number {
  return drawnAt(h, id).y
}

/** How far off the strip card `id` is drawn in the overview at rest (negative is up), in px. */
export function lifted(h: ViewHarness, id: string): number {
  return offsetY(h, id) - cardsOf().place(OVERVIEW, 0).y
}

/** Flicks card `id` up and lets go. */
export function flick(h: ViewHarness, id: string): void {
  swipe(h, card(h, id), { x: MID_X, y: 400 }, { x: MID_X, y: 300 }, 100)
}
