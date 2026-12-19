import { describe, expect, test } from 'bun:test'
import {
  axisIntent,
  closesCard,
  GestureAxis,
  isFlickUp,
  opensOverview,
  project,
  rubberband,
  rubberClamp,
  snapSlot,
  SwipeConst,
  SwipeTracker,
  unrubberband,
  unrubberClamp,
  type SwipeRelease,
} from '../../../src/wm/sensors/swipe'

const WIDTH = 390
const HEIGHT = 800
/** Where the cards reach the picker's size. */
const TRAVEL = 60

function release(init: Partial<SwipeRelease>): SwipeRelease {
  return { dx: 0, dy: 0, velocity: { x: 0, y: 0 }, durationMs: 1000, ...init }
}

describe('SwipeTracker', () => {
  test('reads the release velocity from the last 150 ms of moves', () => {
    const tracker = new SwipeTracker()
    // A slow start the history forgets, then 2 px/ms upward.
    tracker.push({ x: 0, y: 0 }, 0)
    tracker.push({ x: 0, y: -10 }, 200)
    for (let t = 220; t <= 300; t += 20) tracker.push({ x: 0, y: -10 - (t - 200) * 2 }, t)
    expect(tracker.velocity(300).y).toBeCloseTo(-2, 5)
    expect(tracker.velocity(300).x).toBe(0)
  })

  test('a finger that rests before lifting has no velocity, and old times are ignored', () => {
    const tracker = new SwipeTracker()
    tracker.push({ x: 0, y: 0 }, 0)
    tracker.push({ x: 100, y: 0 }, 50)
    tracker.push({ x: 999, y: 999 }, 10)
    expect(tracker.velocity(50).x).toBeCloseTo(2, 5)
    expect(tracker.velocity(400)).toEqual({ x: 0, y: 0 })
  })
})

describe('Gesture math', () => {
  test('projection coasts with the deceleration rate', () => {
    expect(project(10, 0)).toBe(10)
    expect(project(0, 1)).toBeCloseTo(-1 / Math.log(SwipeConst.Deceleration), 6)
  })

  test('the rubberband is odd, monotonic and bounded by the dimension', () => {
    expect(rubberband(0, HEIGHT)).toBe(0)
    expect(rubberband(-50, HEIGHT)).toBeCloseTo(-rubberband(50, HEIGHT), 9)
    expect(rubberband(100, HEIGHT)).toBeGreaterThan(rubberband(50, HEIGHT))
    expect(rubberband(1e9, HEIGHT)).toBeLessThan(HEIGHT)
    expect(rubberClamp(50, 0, 100, HEIGHT)).toBe(50)
    expect(rubberClamp(120, 0, 100, HEIGHT)).toBeCloseTo(100 + rubberband(20, HEIGHT), 9)
  })

  test('undoing a rubberband finds the value that drew it', () => {
    for (const value of [-900, -260, -40, 0, 40, 260, 900]) {
      expect(unrubberband(rubberband(value, HEIGHT), HEIGHT)).toBeCloseTo(value, 6)
      const drawn = rubberClamp(value + 50, 0, 100, HEIGHT)
      expect(unrubberClamp(drawn, 0, 100, HEIGHT)).toBeCloseTo(value + 50, 6)
    }
    // Further than a rubberband ever draws, it is taken from as far as it reaches.
    const far = unrubberband(-2 * HEIGHT, HEIGHT)
    expect(rubberband(far, HEIGHT)).toBeCloseTo(-HEIGHT * SwipeConst.RubberbandReach, 6)
  })

  test('a drag picks its axis past the intent distance', () => {
    expect(axisIntent(5, 5)).toBeNull()
    expect(axisIntent(SwipeConst.AxisIntentPx, 1)).toBe(GestureAxis.X)
    expect(axisIntent(2, -SwipeConst.AxisIntentPx)).toBe(GestureAxis.Y)
  })

  test('a flick is fast, long enough and short in time', () => {
    const flick = release({ dy: -60, velocity: { x: 0, y: -0.6 }, durationMs: 200 })
    expect(isFlickUp(flick)).toBe(true)
    expect(isFlickUp({ ...flick, dy: -40 })).toBe(false)
    expect(isFlickUp({ ...flick, durationMs: 300 })).toBe(false)
    expect(isFlickUp({ ...flick, velocity: { x: 0, y: -0.4 } })).toBe(false)
  })

  test('the handle opens the overview past 28 % of the height or on a flick up', () => {
    const threshold = HEIGHT * SwipeConst.OverviewFraction
    expect(opensOverview(release({ dy: -threshold + 1, dx: WIDTH }), HEIGHT, TRAVEL)).toBe(false)
    expect(opensOverview(release({ dy: -threshold - 1, dx: WIDTH }), HEIGHT, TRAVEL)).toBe(true)
    const flick = release({ dy: -60, velocity: { x: 0, y: -0.6 }, durationMs: 120 })
    expect(opensOverview(flick, HEIGHT, 2 * HEIGHT)).toBe(true)
    expect(opensOverview(release({ dx: WIDTH }), HEIGHT, TRAVEL)).toBe(false)
  })

  test('a drag more up than sideways opens it where the cards reach their size', () => {
    const opens = (init: Partial<SwipeRelease>) => opensOverview(release(init), HEIGHT, TRAVEL)
    expect(opens({ dy: -TRAVEL - 1, dx: TRAVEL })).toBe(true)
    expect(opens({ dy: -TRAVEL + 1 })).toBe(false)
    expect(opens({ dy: -TRAVEL - 1, dx: -TRAVEL - 2 })).toBe(false)
    // It counts where the release would coast to, either way.
    expect(opens({ dy: -TRAVEL / 2, velocity: { x: 0, y: -0.2 } })).toBe(true)
    expect(opens({ dy: -2 * TRAVEL, velocity: { x: 0, y: 0.4 } })).toBe(false)
  })

  test('a card closes past half its height or on a flick', () => {
    expect(closesCard(release({ dy: -201 }), 400)).toBe(true)
    expect(closesCard(release({ dy: -199 }), 400)).toBe(false)
    const flick = release({ dy: -60, velocity: { x: 0, y: -0.6 }, durationMs: 120 })
    expect(closesCard(flick, 400)).toBe(true)
  })

  test('the strip snaps where it would coast to, inside its slots', () => {
    expect(snapSlot(1.4, 0, 4)).toBe(1)
    expect(snapSlot(1.4, 0.01, 4)).toBe(4 - 1)
    expect(snapSlot(0.2, -0.01, 4)).toBe(0)
    expect(snapSlot(3, 0, 0)).toBe(0)
  })
})
