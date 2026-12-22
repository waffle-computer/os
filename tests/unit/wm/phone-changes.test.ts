import { describe, expect, test } from 'bun:test'
import { DEFAULT_VIEWPORT, LayerKind, WmCommandKind, type WmCommand } from '../../../src/wm'
import { addTerminal, type ViewHarness } from './harness'
import {
  APP_PITCH,
  cardX,
  HANDLE_Y,
  MID_X,
  batch,
  centred,
  comeBack,
  expectApp,
  find,
  focus,
  hold,
  lift,
  offset,
  offsetY,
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

/** Sends window `id` to another output. */
function sendAway(h: ViewHarness, id: string): void {
  batch(h, { kind: WmCommandKind.MoveToOutput, windowId: id, output: SIDE })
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
      sendAway(h, 't1')
      focus(h, 't3')
      h.views.toggleOverview()
      settle(h)
      expect(offset(h, 't3')).toBeCloseTo(0, 6)
      batch(
        h,
        { kind: WmCommandKind.RemoveWindow, id: 't2' },
        { kind: WmCommandKind.RemoveWindow, id: 't3' },
        ...comeBack('t1', 't4'),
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
    sendAway(h, 't1')
    focus(h, 't2')
    h.views.toggleOverview()
    settle(h)
    const at = { x: 380, y: STRIP_Y }
    hold(h, find(h, 'wos-overview'), { x: 25, y: STRIP_Y }, at)
    const pulled = offset(h, 't2')
    expect(pulled).toBeGreaterThan(0)
    batch(h, ...comeBack('t1', 't2'))
    expect(overviewOpen(h)).toBe(true)
    expect(offset(h, 't2')).toBeCloseTo(pulled, 6)
    // The finger goes on from there.
    h.doc.body.dispatchEvent(pointer('pointermove', at, 1000))
    expect(offset(h, 't2')).toBeCloseTo(pulled, 6)
    h.doc.body.dispatchEvent(pointer('pointermove', { x: at.x - 40, y: STRIP_Y }, 1100))
    expect(offset(h, 't2')).toBeCloseTo(pulled - 40, 6)
    lift(h, { x: at.x - 40, y: STRIP_Y })
    settle(h)
    // The strip rests on a card, whichever it is.
    const places = [-1, 0, 1].map((slots) => cardX(slots))
    expect(places.some((x) => Math.abs(x - offset(h, 't2')) < 1e-6)).toBe(true)
  })
})

describe('A window that opens under a held handle', () => {
  /** Throws the handle from app `front` through `xs`, 30 ms apart; a window opens before it lifts. */
  function thrown(front: string, xs: readonly number[]): ViewHarness {
    const h = animated(front, 't1', 't2', 't3')
    const at = (x: number) => ({ x, y: HANDLE_Y })
    find(h, 'wos-home-handle').dispatchEvent(pointer('pointerdown', at(xs[0]!), 1000))
    let time = 1000
    for (const x of xs.slice(1)) {
      time += 30
      h.doc.body.dispatchEvent(pointer('pointermove', at(x), time))
    }
    h.mount(addTerminal('t4', { focus: false }))
    h.engine.frame.flush()
    h.doc.body.dispatchEvent(pointer('pointerup', at(xs.at(-1)!), time + 5))
    settle(h)
    return h
  }

  test('behind the last app, it never takes a throw past the end', () => {
    expectApp(thrown('t3', [300, 260, 200, 140]), 't3')
  })

  test('behind it, where it was not thrown, it leaves the throw alone', () => {
    expectApp(thrown('t2', [200, 230, 270]), 't1')
  })

  test('in front, it fades in without drawing over where the finger takes it', () => {
    const h = animated('t1', 't1', 't2')
    press(h, MID_X, 30)
    h.mount(addTerminal('t3'))
    h.engine.frame.flush()
    const enter = h.frameOf('t3').animations.at(-1)!
    expect(enter.keyframes.map((frame) => frame.opacity)).toEqual([0, 1])
    expect(enter.keyframes.some((frame) => 'transform' in frame)).toBe(false)
    h.doc.body.dispatchEvent(pointer('pointermove', { x: MID_X + 70, y: HANDLE_Y }, 2200))
    expect(offset(h, 't3')).toBeGreaterThan(0)
  })
})

describe('The strip at rest', () => {
  test('leaves a console open that came down while it was still moving', () => {
    const h = animated('t1', 't1', 't2')
    throwLeft(h)
    const console = {
      id: 'console',
      kind: LayerKind.ConsolePanel,
      parentId: null,
      connectionGen: null,
      holdsFocus: true,
      dismissOnEscape: true,
      dismissOnOutside: true,
    }
    h.engine.run([{ kind: WmCommandKind.OpenLayer, layer: console }])
    settle(h)
    expect(h.engine.layers).toEqual([console])
    h.engine.run([{ kind: WmCommandKind.LayerEscape }])
    expect(h.engine.focusedId).toBe('t2')
  })

  test('tells whoever measured a window drawn as a card that it is in its place', () => {
    const h = animated('t1', 't1', 't2')
    const posed = () => Boolean(h.frameOf('t1').style.transform)
    const closings: (() => void)[] = [
      () => h.views.toggleOverview(),
      () => h.engine.run([{ kind: WmCommandKind.LayerEscape }]),
    ]
    for (const close of closings) {
      h.views.toggleOverview()
      settle(h)
      expect(posed()).toBe(true)
      close()
      h.engine.frame.flush()
      const reported = h.layoutApplied
      settle(h)
      expect(posed()).toBe(false)
      expect(h.layoutApplied).toBeGreaterThan(reported)
    }
    // A swipe that comes back changes no window, yet one may have moved on the way.
    swipeSideways(h, 60)
    const reported = h.layoutApplied
    settle(h)
    expect(h.layoutApplied).toBe(reported + 1)
  })

  test('measures nothing while a finger moves', () => {
    const h = animated('t1', 't1', 't2')
    const reported = h.layoutApplied
    press(h, MID_X, 30)
    for (let i = 0; i < 5; i++) step(h)
    expect(h.layoutApplied).toBe(reported)
  })
})

describe('A press that catches the picker springing back past an end', () => {
  test('pans on from where the strip is drawn', () => {
    const h = animated('t1', 't1', 't2')
    h.views.toggleOverview()
    settle(h)
    const strip = find(h, 'wos-overview')
    const at = (x: number) => ({ x, y: STRIP_Y })
    swipe(h, strip, at(60), at(360), 400)
    step(h)
    const drawn = offset(h, 't1')
    expect(drawn).toBeGreaterThan(50)
    strip.dispatchEvent(pointer('pointerdown', at(MID_X), 2000))
    h.doc.body.dispatchEvent(pointer('pointermove', at(MID_X + 10), 2100))
    // Past the end a finger pulls the strip by less than it moves itself.
    expect(offset(h, 't1')).toBeGreaterThan(drawn)
    expect(offset(h, 't1')).toBeLessThan(drawn + 10)
  })
})

describe('A press that catches the picker springing back up or down', () => {
  const FROM_Y = 400
  const at = (y: number) => ({ x: MID_X, y })
  const drawnY = (h: ViewHarness) => offsetY(h, 't1')

  test('pulls on from where the strip or the card is drawn', () => {
    const pulls = [
      { on: 'wos-card-new', way: 1 },
      { on: 'wos-card-new', way: -1 },
      { on: 'wos-card', way: 1 },
    ]
    for (const { on, way } of pulls) {
      const h = animated('t1', 't1', 't2')
      h.views.toggleOverview()
      settle(h)
      const target = find(h, on)
      swipe(h, target, at(FROM_Y), at(FROM_Y + way * 300), 400)
      step(h)
      const drawn = way * drawnY(h)
      expect(drawn).toBeGreaterThan(50)
      target.dispatchEvent(pointer('pointerdown', at(FROM_Y), 2000))
      h.doc.body.dispatchEvent(pointer('pointermove', at(FROM_Y + way * 10), 2100))
      // It already gives way to the finger, which pulls it by less than it moves itself.
      expect(way * drawnY(h)).toBeGreaterThan(drawn)
      expect(way * drawnY(h)).toBeLessThan(drawn + 10)
    }
  })
})

describe('Phone handle catching the strip', () => {
  test('a press that catches the app springing back up pulls it on from there', () => {
    const h = animated('t1', 't1', 't2')
    const drawnY = () => offsetY(h, 't1')
    const at = (y: number) => ({ x: MID_X, y: HANDLE_Y + y })
    const handle = find(h, 'wos-home-handle')
    swipe(h, handle, at(0), at(60), 400)
    step(h)
    const drawn = drawnY()
    expect(drawn).toBeGreaterThan(5)
    handle.dispatchEvent(pointer('pointerdown', at(0), 2000))
    h.doc.body.dispatchEvent(pointer('pointermove', at(10), 2100))
    expect(drawnY()).toBeGreaterThan(drawn)
    expect(drawnY()).toBeLessThan(drawn + 10)
  })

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
