import { describe, expect, test } from 'bun:test'
import { WmCommandKind } from '../../../src/wm'
import { arrivalOrder } from '../../../src/wm/view/arrival'
import { addTerminal, type ViewHarness } from './harness'
import {
  animatedOverview,
  APP_PITCH,
  batch,
  card,
  cardX,
  CARD_SCALE,
  expectApp,
  find,
  focus,
  HANDLE_Y,
  lift,
  MID_X,
  offset,
  overviewOpen,
  phone,
  pointer,
  remove,
  settle,
  step,
  visible,
} from './phone-harness'

/** A phone with motion on, its windows opened in order, with `front` on the screen. */
function onApp(front: string, ...ids: string[]): ViewHarness {
  const h = phone(...ids)
  h.doc.defaultView.prefersReducedMotion = false
  focus(h, front)
  settle(h)
  return h
}

function open(h: ViewHarness, id: string): void {
  h.mount(addTerminal(id))
  h.engine.frame.flush()
}

function scale(h: ViewHarness, id: string): number {
  const drawn = h.frameOf(id).style.scale
  return drawn ? Number(drawn) : 1
}

/** Opens `id` from the picker, with a tap on `+ Term`. */
function tapNewTerminal(h: ViewHarness, id: string): void {
  h.openTerminal = () => open(h, id)
  find(h, 'wos-overview')
    .findFirst((el) => el.dataset.action === 'new-terminal')!
    .click()
}

function pressHandle(h: ViewHarness): void {
  find(h, 'wos-home-handle').dispatchEvent(pointer('pointerdown', { x: MID_X, y: HANDLE_Y }, 2000))
}

function moveHandle(h: ViewHarness, dx: number, dy = 0): void {
  h.doc.body.dispatchEvent(pointer('pointermove', { x: MID_X + dx, y: HANDLE_Y + dy }, 2100))
}

function steps(h: ViewHarness, count: number): void {
  for (let i = 0; i < count; i++) step(h)
}

describe('A window that opens from the picker', () => {
  test('gets its card where + Term was, and zooms up from there', () => {
    const h = animatedOverview('t1', 't2')
    tapNewTerminal(h, 't3')
    expect(overviewOpen(h)).toBe(false)
    expect(h.engine.focusedId).toBe('t3')
    expect(scale(h, 't3')).toBeCloseTo(CARD_SCALE, 6)
    expect(offset(h, 't3')).toBeCloseTo(cardX(1), 6)
    expect(offset(h, 't2')).toBe(0)
    let last = scale(h, 't3')
    for (let i = 0; i < 5; i++) {
      step(h)
      expect(scale(h, 't3')).toBeGreaterThan(last)
      last = scale(h, 't3')
    }
    expect(last).toBeLessThan(1)
    settle(h)
    expectApp(h, 't3')
  })

  test('moves as a card that is picked there does', () => {
    const opened = animatedOverview('t1', 't2')
    tapNewTerminal(opened, 't3')
    const picked = onApp('t2', 't1', 't2', 't3')
    picked.views.toggleOverview()
    settle(picked)
    card(picked, 't3').click()
    for (let i = 0; i < 8; i++) {
      step(opened)
      step(picked)
      expect(scale(opened, 't3')).toBeCloseTo(scale(picked, 't3'), 6)
      expect(offset(opened, 't3')).toBeCloseTo(offset(picked, 't3'), 6)
    }
  })

  test('late frames during startup still show both halves of the zoom', () => {
    const h = animatedOverview('t1', 't2')
    tapNewTerminal(h, 't3')
    const middle = (CARD_SCALE + 1) / 2
    const sizes: number[] = []
    // Gaps between draws while Safari opens the keyboard and the terminal starts.
    for (const gap of [6, 105, 44, 81, 23, 16]) {
      h.time += gap
      h.clock.tick()
      sizes.push(scale(h, 't3'))
    }
    expect(sizes[1]).toBeGreaterThan(CARD_SCALE)
    expect(sizes[1]).toBeLessThan(middle)
    expect(sizes.some((size) => size > middle && size < 1)).toBe(true)
    settle(h)
    expectApp(h, 't3')
  })

  test('zooms up in the middle when + Term is all there is', () => {
    const h = animatedOverview('t1')
    remove(h, 't1')
    settle(h)
    tapNewTerminal(h, 't2')
    expect(offset(h, 't2')).toBe(0)
    expect(scale(h, 't2')).toBeCloseTo(CARD_SCALE, 6)
    step(h)
    expect(scale(h, 't2')).toBeGreaterThan(CARD_SCALE)
    expect(scale(h, 't2')).toBeLessThan(1)
    settle(h)
    expectApp(h, 't2')
  })

  test('makes no card jump when another window closes on the way', () => {
    const h = animatedOverview('t1', 't2', 't3')
    tapNewTerminal(h, 't4')
    step(h)
    expect(visible(h)).toContain('t2')
    const before = { t2: offset(h, 't2'), t4: offset(h, 't4') }
    remove(h, 't3')
    expect(offset(h, 't2')).toBeCloseTo(before.t2, 6)
    expect(offset(h, 't4')).toBeCloseTo(before.t4, 6)
    settle(h)
    expectApp(h, 't4')
  })

  test('returns to the app when none can open', () => {
    const h = animatedOverview('t1', 't2')
    tapNewTerminal(h, 't3')
    settle(h)
    h.views.toggleOverview()
    settle(h)
    h.openTerminal = null
    find(h, 'wos-overview')
      .findFirst((el) => el.dataset.action === 'new-terminal')!
      .click()
    expect(overviewOpen(h)).toBe(false)
    step(h)
    expect(scale(h, 't3')).toBeLessThan(1)
    settle(h)
    expectApp(h, 't3')
  })
})

describe('A window that opens over an app', () => {
  test.each(['t1', 't3', 't5'])('slides in beside %s, past no other window', (front) => {
    const h = onApp(front, 't1', 't2', 't3', 't4', 't5')
    open(h, 't6')
    expect(h.engine.focusedId).toBe('t6')
    // The browser gives no focus to a hidden window, so it is shown beside the screen already.
    expect(visible(h)).toEqual([front, 't6'])
    expect(offset(h, 't6')).toBeCloseTo(APP_PITCH, 6)
    expect(offset(h, front)).toBe(0)
    let last = APP_PITCH
    for (let i = 0; i < 6; i++) {
      step(h)
      expect(visible(h)).toEqual([front, 't6'])
      expect(offset(h, 't6')).toBeLessThan(last)
      expect(offset(h, 't6') - offset(h, front)).toBeCloseTo(APP_PITCH, 6)
      expect(scale(h, 't6')).toBe(1)
      last = offset(h, 't6')
    }
    expect(last).toBeGreaterThan(0)
    settle(h)
    expectApp(h, 't6')
  })

  test('is opaque from the first frame', () => {
    const h = onApp('t1', 't1')
    open(h, 't2')
    expect(h.frameOf('t2').animations).toEqual([])
    h.views.toggleOverview()
    settle(h)
    tapNewTerminal(h, 't3')
    expect(h.frameOf('t3').animations).toEqual([])
  })

  test('a late first draw still shows the outgoing app beside the arriving one', () => {
    const h = onApp('t1', 't1')
    open(h, 't2')
    h.time += 124
    h.clock.tick()
    expect(offset(h, 't2')).toBeGreaterThan(APP_PITCH / 2)
    expect(offset(h, 't2')).toBeLessThan(APP_PITCH)
    expect(visible(h)).toEqual(['t1', 't2'])
    settle(h)
    expectApp(h, 't2')
  })

  test('a second one carries on from where the first is drawn', () => {
    const h = onApp('t1', 't1', 't2', 't3')
    open(h, 't4')
    steps(h, 3)
    const before = { t1: offset(h, 't1'), t4: offset(h, 't4') }
    open(h, 't5')
    expect(offset(h, 't1')).toBeCloseTo(before.t1, 6)
    expect(offset(h, 't4')).toBeCloseTo(before.t4, 6)
    steps(h, 5)
    expect(visible(h)).toEqual(['t4', 't5'])
    expect(offset(h, 't5')).toBeGreaterThan(0)
    expect(offset(h, 't5') - offset(h, 't4')).toBeCloseTo(APP_PITCH, 6)
    settle(h)
    expectApp(h, 't5')
  })

  test('keeps coming when another window closes', () => {
    const h = onApp('t2', 't1', 't2', 't3')
    open(h, 't4')
    steps(h, 3)
    const at = offset(h, 't4')
    remove(h, 't3')
    expect(offset(h, 't4')).toBeCloseTo(at, 6)
    expect(visible(h)).toEqual(['t2', 't4'])
    settle(h)
    expectApp(h, 't4')
  })

  test('leaves the app it came in over when it closes on the way', () => {
    const h = onApp('t2', 't1', 't2', 't3')
    open(h, 't4')
    steps(h, 3)
    remove(h, 't4')
    settle(h)
    expectApp(h, 't2')
  })

  test('gives way to another app brought to the front', () => {
    const h = onApp('t1', 't1', 't2')
    open(h, 't3')
    steps(h, 3)
    focus(h, 't1')
    settle(h)
    expectApp(h, 't1')
  })
})

describe('A finger that catches a new window', () => {
  test('a tap lets it finish', () => {
    const h = onApp('t1', 't1', 't2', 't3')
    open(h, 't4')
    step(h)
    pressHandle(h)
    const at = offset(h, 't4')
    steps(h, 3)
    expect(offset(h, 't4')).toBe(at)
    lift(h, { x: MID_X, y: HANDLE_Y })
    step(h)
    expect(offset(h, 't4')).toBeLessThan(at)
    settle(h)
    expectApp(h, 't4')
  })

  test('a swipe goes to the app beside it in the strip', () => {
    const h = onApp('t1', 't1', 't2', 't3')
    open(h, 't4')
    steps(h, 3)
    const at = offset(h, 't4')
    pressHandle(h)
    moveHandle(h, 20)
    expect(offset(h, 't4')).toBeCloseTo(at + 20, 6)
    steps(h, 30)
    expect(visible(h)).toEqual(['t3', 't4'])
    moveHandle(h, 300)
    lift(h, { x: MID_X + 300, y: HANDLE_Y })
    settle(h)
    expectApp(h, 't3')
  })

  test('a swipe up opens the picker on it', () => {
    const h = animatedOverview('t1', 't2')
    tapNewTerminal(h, 't3')
    steps(h, 3)
    pressHandle(h)
    moveHandle(h, 0, -400)
    lift(h, { x: MID_X, y: HANDLE_Y - 400 })
    settle(h)
    expect(overviewOpen(h)).toBe(true)
    expect(offset(h, 't3')).toBe(0)
  })

  test('the picker opens from the middle of it, with every card in its place', () => {
    const h = onApp('t1', 't1', 't2', 't3')
    open(h, 't4')
    steps(h, 3)
    h.views.toggleOverview()
    settle(h)
    expect(overviewOpen(h)).toBe(true)
    for (const [slot, id] of ['t1', 't2', 't3', 't4'].entries()) {
      expect(offset(h, id)).toBeCloseTo(cardX(slot - 3), 6)
    }
  })
})

describe('A window that opens without moving in', () => {
  test('with reduced motion, from the picker and over an app', () => {
    const h = phone('t1', 't2')
    h.views.toggleOverview()
    tapNewTerminal(h, 't3')
    expectApp(h, 't3')
    open(h, 't4')
    expectApp(h, 't4')
  })

  test('the first one of an empty screen fades in, as at boot', () => {
    const h = phone()
    h.doc.defaultView.prefersReducedMotion = false
    open(h, 't1')
    expectApp(h, 't1')
    expect(h.frameOf('t1').animations).toHaveLength(1)
  })

  test('one that opens behind the app', () => {
    const h = onApp('t1', 't1')
    h.mount(addTerminal('t2', { focus: false }))
    h.engine.frame.flush()
    expectApp(h, 't1')
  })

  test('one that takes the place of the app on the screen', () => {
    const h = onApp('t2', 't1', 't2')
    batch(h, { kind: WmCommandKind.RemoveWindow, id: 't2' }, addTerminal('t3'))
    expectApp(h, 't3')
  })
})

describe('The strip as a new window comes in', () => {
  const ORDER = ['a', 'b', 'c', 'd', 'e']

  test.each([
    { id: 'e', beside: ['a'], drawn: ['b', 'c', 'd', 'a', 'e'] },
    { id: 'e', beside: ['a', 'b'], drawn: ['c', 'd', 'a', 'b', 'e'] },
    { id: 'a', beside: ['d'], drawn: ['a', 'd', 'b', 'c', 'e'] },
    { id: 'c', beside: ['b', 'd'], drawn: ORDER },
    { id: 'e', beside: ['gone'], drawn: ORDER },
    { id: 'gone', beside: ['a'], drawn: ORDER },
  ])('$id beside $beside keeps its slot', ({ id, beside, drawn }) => {
    const order = arrivalOrder(ORDER, { id, beside })
    expect(order).toEqual(drawn)
    expect(order.indexOf(id)).toBe(ORDER.indexOf(id))
  })
})
