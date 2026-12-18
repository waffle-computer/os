import { describe, expect, test } from 'bun:test'
import { DEFAULT_VIEWPORT, MAIN_OUTPUT, WmCommandKind, type WmCommand } from '../../../src/wm'
import { addTerminal, type ViewHarness } from './harness'
import {
  APP_PITCH,
  CARD_PITCH,
  HANDLE_Y,
  MID_X,
  batch,
  centred,
  expectApp,
  find,
  focus,
  hold,
  lift,
  offset,
  overviewOpen,
  phone,
  pointer,
  settle,
  step,
  swipe,
  swipeSideways,
} from './phone-harness'

const SIDE = 'side'
const STRIP_Y = 700

/** A phone with motion on, its windows opened in order, with `front` in front. */
function animated(front: string, ...ids: string[]): ViewHarness {
  const h = phone(...ids)
  h.doc.defaultView.prefersReducedMotion = false
  focus(h, front)
  return h
}

/** Throws the handle 80 px to the left in 100 ms: the strip carries on to the next app. */
function throwLeft(h: ViewHarness): void {
  const at = (x: number) => ({ x, y: HANDLE_Y })
  swipe(h, find(h, 'wos-home-handle'), at(235), at(155), 100)
  step(h)
}

/** Presses the handle at `x` and moves it `moved` px sideways, without letting go. */
function press(h: ViewHarness, x: number, moved: number): void {
  find(h, 'wos-home-handle').dispatchEvent(pointer('pointerdown', { x, y: HANDLE_Y }, 2000))
  if (moved === 0) return
  h.doc.body.dispatchEvent(pointer('pointermove', { x: x + moved, y: HANDLE_Y }, 2100))
}

/** Throws the last of `used` toward the app after it, and catches it before halfway. */
function caughtThrow(used: readonly string[], moved: number): ViewHarness {
  const h = animated(used[0]!, 't1', 't2', 't3')
  const front = used.at(-1)!
  focus(h, front)
  throwLeft(h)
  expect(offset(h, front)).toBeGreaterThan(-APP_PITCH / 2)
  press(h, 195, moved)
  return h
}

/** Lifts the finger at `x`, long after its last move. */
function release(h: ViewHarness, x: number): void {
  h.doc.body.dispatchEvent(pointer('pointerup', { x, y: HANDLE_Y }, 3000))
}

function move(h: ViewHarness, id: string, output: string): void {
  h.engine.run([{ kind: WmCommandKind.MoveToOutput, windowId: id, output }])
  h.engine.frame.flush()
}

function withSide(h: ViewHarness): ViewHarness {
  h.engine.run([{ kind: WmCommandKind.AttachOutput, id: SIDE, viewport: DEFAULT_VIEWPORT }])
  return h
}

const ADD_T4 = addTerminal('t4')
const REMOVE_T1: WmCommand = { kind: WmCommandKind.RemoveWindow, id: 't1' }
const REMOVE_T2: WmCommand = { kind: WmCommandKind.RemoveWindow, id: 't2' }
const REMOVE_T3: WmCommand = { kind: WmCommandKind.RemoveWindow, id: 't3' }

/** Throws to the next app, caught by a second press, whose app or front app then changes. */
const CAUGHT = [
  // The app it heads for exits: the one in front stays.
  { used: ['t2'], change: [REMOVE_T3], lands: 't2' },
  // One opens in front of the app it left, or takes its place.
  { used: ['t1'], change: [ADD_T4], lands: 't4' },
  { used: ['t1'], change: [REMOVE_T1, ADD_T4], lands: 't4' },
  // The app it left exits: the last used one comes to the front.
  { used: ['t3', 't2'], change: [REMOVE_T2], lands: 't3' },
  { used: ['t1', 't2'], change: [REMOVE_T2], lands: 't1' },
].flatMap((run) => [0, 30, -30].map((moved) => ({ ...run, moved })))

describe('Phone handle while windows change', () => {
  test('a caught throw lifts on the app in front once its app or the front changes', () => {
    for (const { used, change, lands, moved } of CAUGHT) {
      const h = caughtThrow(used, moved)
      batch(h, ...change)
      // The app in front fills the screen, and a finger that holds still lifts on it.
      expect(h.engine.focusedId).toBe(lands)
      expect(offset(h, lands)).toBeCloseTo(0, 6)
      release(h, 195 + moved)
      settle(h)
      expectApp(h, lands)
    }
  })

  test('a finger that moves on after the change pulls the app in front by that much', () => {
    for (const { used, change, lands, moved } of CAUGHT) {
      const h = caughtThrow(used, moved)
      batch(h, ...change)
      const before = h.engine.windowIds.indexOf(lands) > 0
      const x = 195 + moved + (before ? 20 : -20)
      h.doc.body.dispatchEvent(pointer('pointermove', { x, y: HANDLE_Y }, 2200))
      expect(offset(h, lands)).toBeCloseTo(before ? 20 : -20, 6)
      release(h, x)
      settle(h)
      expectApp(h, lands)
    }
  })

  test('speed from before a window opens in front never throws it aside', () => {
    for (const side of [1, -1]) {
      const h = animated('t2', 't1', 't2', 't3')
      const at = (dx: number) => ({ x: MID_X + side * dx, y: HANDLE_Y })
      find(h, 'wos-home-handle').dispatchEvent(pointer('pointerdown', at(-60), 1000))
      h.doc.body.dispatchEvent(pointer('pointermove', at(0), 1045))
      h.doc.body.dispatchEvent(pointer('pointermove', at(60), 1090))
      h.mount(addTerminal('t4'))
      h.doc.body.dispatchEvent(pointer('pointerup', at(60), 1095))
      settle(h)
      expectApp(h, 't4')
    }
  })

  test('a window that opens in front of a swipe up leaves it as far up as it was', () => {
    const h = phone('t1', 't2')
    const up = { x: MID_X, y: HANDLE_Y - 300 }
    hold(h, find(h, 'wos-home-handle'), { x: MID_X, y: HANDLE_Y }, up)
    const drawn = h.frameOf('t2').style.transform
    h.mount(addTerminal('t3'))
    expect(h.frameOf('t3').style.transform).toBe(drawn)
    lift(h, up)
    expect(overviewOpen(h)).toBe(true)
    expect(centred(h)).toBe('t3')
  })

  test('a window that opens behind a pulled strip leaves it where it was drawn', () => {
    const releases = [
      // Lifted where it rests, it stays on the app it was pulled from…
      { added: 0, lands: 't3' },
      // …and only travel after the change counts.
      { added: -120, lands: 't4' },
    ]
    for (const { added, lands } of releases) {
      const h = phone('t1', 't2', 't3')
      hold(h, find(h, 'wos-home-handle'), { x: 320, y: HANDLE_Y }, { x: 60, y: HANDLE_Y })
      const pulled = offset(h, 't3')
      h.mount(addTerminal('t4', { focus: false }))
      expect(offset(h, 't3')).toBeCloseTo(pulled, 6)
      lift(h, { x: 60 + added, y: HANDLE_Y })
      expectApp(h, lands)
    }
  })

  test('a window that opens in front during a press takes the strip when it lifts', () => {
    const presses = [
      // Held still on a strip springing back from either side of the first app…
      { front: 't1', pulled: 100, held: 0 },
      { front: 't1', pulled: -100, held: 0 },
      // …or pulled past either end, or most of the way to the app beside it.
      { front: 't1', pulled: 0, held: 260 },
      { front: 't3', pulled: 0, held: -260 },
      { front: 't2', pulled: 0, held: 260 },
    ]
    for (const { front, pulled, held } of presses) {
      const h = animated(front, 't1', 't2', 't3')
      if (pulled !== 0) swipeSideways(h, pulled)
      step(h)
      press(h, MID_X - held / 2, held)
      h.mount(addTerminal('t4'))
      expect(offset(h, 't4')).toBeCloseTo(0, 6)
      release(h, MID_X + held / 2)
      settle(h)
      expectApp(h, 't4')
    }
  })
})

describe('Phone picker while windows change', () => {
  test('a window that comes back while others close leaves the strip on the next card', () => {
    for (const reducedMotion of [true, false]) {
      const h = withSide(phone('t1', 't2', 't3', 't4', 't5'))
      h.doc.defaultView.prefersReducedMotion = reducedMotion
      move(h, 't1', SIDE)
      focus(h, 't3')
      h.views.toggleOverview()
      settle(h)
      expect(offset(h, 't3')).toBeCloseTo(0, 6)
      batch(
        h,
        { kind: WmCommandKind.RemoveWindow, id: 't2' },
        { kind: WmCommandKind.RemoveWindow, id: 't3' },
        { kind: WmCommandKind.MoveToOutput, windowId: 't1', output: MAIN_OUTPUT },
      )
      settle(h)
      expect(overviewOpen(h)).toBe(true)
      expect(h.engine.windowIds).toEqual(['t1', 't4', 't5'])
      expect(centred(h)).toBe('t4')
    }
  })

  test('a window that comes back before a strip pulled past its start leaves it drawn there', () => {
    const h = withSide(phone('t1', 't2', 't3'))
    h.doc.defaultView.prefersReducedMotion = false
    move(h, 't1', SIDE)
    focus(h, 't2')
    h.views.toggleOverview()
    settle(h)
    const at = { x: 380, y: STRIP_Y }
    hold(h, find(h, 'wos-overview'), { x: 25, y: STRIP_Y }, at)
    const pulled = offset(h, 't2')
    expect(pulled).toBeGreaterThan(0)
    move(h, 't1', MAIN_OUTPUT)
    expect(overviewOpen(h)).toBe(true)
    expect(offset(h, 't2')).toBeCloseTo(pulled, 6)
    // The finger goes on from there.
    h.doc.body.dispatchEvent(pointer('pointermove', at, 1000))
    expect(offset(h, 't2')).toBeCloseTo(pulled, 6)
    h.doc.body.dispatchEvent(pointer('pointermove', { x: at.x - 40, y: STRIP_Y }, 1100))
    expect(offset(h, 't2')).toBeCloseTo(pulled - 40, 6)
    lift(h, { x: at.x - 40, y: STRIP_Y })
    settle(h)
    expect(Math.abs(offset(h, 't2')) % CARD_PITCH).toBeCloseTo(0, 6)
  })
})

describe('Phone handle catching the strip', () => {
  test('a press that catches the strip springing back past an end holds it where it is', () => {
    const h = animated('t1', 't1', 't2', 't3')
    swipeSideways(h, 300)
    step(h)
    const drawn = offset(h, 't1')
    expect(drawn).toBeGreaterThan(0)
    press(h, MID_X, 0)
    expect(offset(h, 't1')).toBeCloseTo(drawn, 6)
    // Further past the end, it rubberbands on from there.
    h.doc.body.dispatchEvent(pointer('pointermove', { x: MID_X + 10, y: HANDLE_Y }, 2100))
    expect(offset(h, 't1')).toBeGreaterThan(drawn)
    expect(offset(h, 't1')).toBeLessThan(drawn + 10)
  })
})
