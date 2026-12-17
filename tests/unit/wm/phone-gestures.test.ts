import { describe, expect, test } from 'bun:test'
import { FakeEvent } from './fake-dom'
import {
  HANDLE_Y,
  MID_X,
  card,
  centred,
  closeWhenAsked,
  escape,
  expectApp,
  find,
  focus,
  hold,
  holdHandle,
  lift,
  overviewOpen,
  phone,
  pointer,
} from './phone-harness'

const MOUSE = { pointerId: 1, pointerType: 'mouse', buttons: 1 }
const STRIP_Y = 400

describe('Phone gesture release', () => {
  test('a sideways swipe counts the travel that arrives with the release', () => {
    const swipes = [
      // Too short until the finger lifts, either way…
      { moved: 180, released: 260, lands: 't1' },
      { moved: -180, released: -260, lands: 't3' },
      // …and far enough until it lifts back where it came from.
      { moved: 260, released: 100, lands: 't2' },
      { moved: -260, released: -100, lands: 't2' },
    ]
    for (const { moved, released, lands } of swipes) {
      const h = phone('t1', 't2', 't3')
      focus(h, 't2')
      holdHandle(h, { x: MID_X + moved, y: HANDLE_Y })
      lift(h, { x: MID_X + released, y: HANDLE_Y })
      expectApp(h, lands)
    }
  })

  test('a swipe up counts the travel that arrives with the release', () => {
    const swipes = [
      { moved: 150, released: 300, opens: true },
      { moved: 300, released: 60, opens: false },
    ]
    for (const { moved, released, opens } of swipes) {
      const h = phone('t1', 't2')
      holdHandle(h, { x: MID_X, y: HANDLE_Y - moved })
      lift(h, { x: MID_X, y: HANDLE_Y - released })
      expect(overviewOpen(h)).toBe(opens)
    }
  })

  test('a swipe whose only travel arrives with the release is still a swipe', () => {
    const h = phone('t1', 't2')
    const handle = find(h, 'wos-home-handle')
    handle.dispatchEvent(pointer('pointerdown', { x: MID_X, y: HANDLE_Y }, 0))
    lift(h, { x: MID_X, y: HANDLE_Y - 300 })
    expect(overviewOpen(h)).toBe(true)
  })

  test('the strip pans by the travel that arrives with the release', () => {
    const pans = [
      { moved: -100, released: -200, lands: 't3' },
      { moved: -200, released: -100, lands: 't2' },
    ]
    for (const { moved, released, lands } of pans) {
      const h = phone('t1', 't2', 't3')
      focus(h, 't2')
      h.views.toggleOverview()
      const from = { x: MID_X, y: STRIP_Y }
      hold(h, find(h, 'wos-overview'), from, { x: MID_X + moved, y: STRIP_Y })
      lift(h, { x: MID_X + released, y: STRIP_Y })
      expect(centred(h)).toBe(lands)
    }
  })

  test('a card closes, or drops back, by the travel that arrives with the release', () => {
    const lifts = [
      { moved: 120, released: 320, left: ['t1'] },
      { moved: 320, released: 60, left: ['t1', 't2'] },
    ]
    for (const { moved, released, left } of lifts) {
      const h = phone('t1', 't2')
      closeWhenAsked(h)
      h.views.toggleOverview()
      const from = { x: MID_X, y: STRIP_Y }
      hold(h, card(h, 't2'), from, { x: MID_X, y: STRIP_Y - moved })
      lift(h, { x: MID_X, y: STRIP_Y - released })
      expect(h.engine.windowIds).toEqual(left)
    }
  })
})

describe('Phone gestures abandoned with the button down', () => {
  test('the click a mouse makes when it lets go never reaches the overview', () => {
    const h = phone('t1', 't2')
    h.views.toggleOverview()
    const glass = find(h, 'wos-overview')
    const from = { x: MID_X, y: STRIP_Y }
    const to = { x: MID_X + 60, y: STRIP_Y }
    hold(h, glass, from, to, MOUSE)
    escape(h)
    lift(h, to, { ...MOUSE, buttons: 0 })
    glass.dispatchEvent(new FakeEvent('click', { detail: 1 }))
    expect(overviewOpen(h)).toBe(true)
    // A press of its own still counts, as does a new one while the last never let go.
    hold(h, glass, from, to, MOUSE)
    escape(h)
    glass.dispatchEvent(pointer('pointerdown', from, 2000, MOUSE))
    lift(h, from, { ...MOUSE, buttons: 0 })
    glass.dispatchEvent(new FakeEvent('click', { detail: 1 }))
    expect(overviewOpen(h)).toBe(false)
  })

  test('a press that replaces a drag whose release never came still clicks', () => {
    // One the strip follows, and one it leaves to the browser at the screen's edge.
    for (const x of [60, 10]) {
      const h = phone('t1', 't2')
      h.views.toggleOverview()
      const from = { x: MID_X, y: STRIP_Y }
      hold(h, find(h, 'wos-overview'), from, { x: MID_X + 60, y: STRIP_Y })
      card(h, 't1').dispatchEvent(pointer('pointerdown', { x, y: STRIP_Y }, 2000))
      h.doc.body.dispatchEvent(pointer('pointerup', { x, y: STRIP_Y }, 2050))
      card(h, 't1').dispatchEvent(new FakeEvent('click', { detail: 1 }))
      expectApp(h, 't1')
    }
  })
})
