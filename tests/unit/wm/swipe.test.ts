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
import {
  CardConst,
  cardInView,
  cardTransform,
  handleOrigin,
  handlePose,
  handleTravel,
  placeCard,
} from '../../../src/wm/view/cards'

const WIDTH = 390
const HEIGHT = 800
const APP = { x: 0, y: 0, width: WIDTH, height: HEIGHT }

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
    expect(opensOverview(release({ dy: -threshold + 1 }), HEIGHT)).toBe(false)
    expect(opensOverview(release({ dy: -threshold - 1 }), HEIGHT)).toBe(true)
    const flick = release({ dy: -60, velocity: { x: 0, y: -0.6 }, durationMs: 120 })
    expect(opensOverview(flick, HEIGHT)).toBe(true)
    expect(opensOverview(release({ dx: WIDTH }), HEIGHT)).toBe(false)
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

describe('Cards', () => {
  test('the front card fills the app at rest and shrinks about its centre in the overview', () => {
    expect(placeCard(APP, { progress: 0, zoom: 0, slot: 2, y: 0 }, 2)).toEqual({
      x: 0,
      y: 0,
      scale: 1,
    })
    const overview = { progress: 1, zoom: 0, slot: 2, y: 0 }
    expect(placeCard(APP, overview, 2).scale).toBe(CardConst.Scale)
    const pitch = WIDTH * CardConst.Scale + CardConst.GapPx
    expect(placeCard(APP, overview, 1).x).toBeCloseTo(-pitch, 9)
    // `transform` applies under `scale`, so the offset is divided by it.
    expect(cardTransform({ x: 30, y: -60, scale: 0.5 })).toBe('translate(60px, -120px)')
  })

  test('a handle drag shrinks the card with its bottom under the finger', () => {
    const travel = handleTravel(APP)
    const half = handlePose(0, -travel / 2, APP, 1, 1)
    expect(half.progress).toBeCloseTo(0.5, 9)
    const card = placeCard(APP, half, 1)
    const bottom = HEIGHT / 2 + card.y + (card.scale * HEIGHT) / 2
    expect(bottom).toBeCloseTo(HEIGHT - travel / 2, 9)
    const full = handlePose(0, -travel, APP, 1, 1)
    expect(full.progress).toBe(1)
    const beyond = handlePose(0, -travel - 100, APP, 1, 1)
    expect(beyond.progress).toBe(1)
    expect(beyond.y).toBeLessThan(full.y)
    expect(beyond.y).toBeGreaterThan(full.y - 100)
  })

  test('a handle drag brings in the app on either side under the finger', () => {
    const pitch = WIDTH + CardConst.GapPx
    const pose = handlePose(100, 0, APP, 1, 2)
    expect(pose.slot).toBeCloseTo(1 - 100 / pitch, 9)
    expect(handlePose(-100, 0, APP, 1, 2).slot).toBeCloseTo(1 + 100 / pitch, 9)
    const origin = handleOrigin(pose, APP, 1, 2)
    expect(origin.x).toBeCloseTo(100, 9)
    expect(origin.y).toBe(-0)
  })

  test('a handle drag rubberbands at both ends of the strip and past the next app', () => {
    const pitch = WIDTH + CardConst.GapPx
    const expectRubberband = (dx: number, from: number, last: number, limit: number) => {
      const beyond = Math.abs(handlePose(dx, 0, APP, from, last).slot - limit)
      expect(beyond).toBeGreaterThan(0)
      expect(beyond).toBeLessThan(Math.abs(dx) / pitch - Math.abs(limit - from))
    }
    expectRubberband(100, 0, 0, 0)
    expectRubberband(-100, 0, 0, 0)
    expectRubberband(100, 0, 2, 0)
    expectRubberband(-100, 2, 2, 2)
    expectRubberband(1.5 * pitch, 3, 4, 2)
    expectRubberband(-1.5 * pitch, 3, 8, 4)
  })

  test('a handle drag found from the pose it drew goes on from there, rubberband and all', () => {
    const pitch = WIDTH + CardConst.GapPx
    const drags = [
      { dx: 100, from: 1, last: 2 },
      { dx: -100, from: 2, last: 2 },
      { dx: 260, from: 0, last: 2 },
      { dx: 1.5 * pitch, from: 3, last: 4 },
      { dx: -1.5 * pitch, from: 3, last: 8 },
    ]
    for (const { dx, from, last } of drags) {
      const pose = handlePose(dx, 0, APP, from, last)
      expect(handleOrigin(pose, APP, from, last).x).toBeCloseTo(dx, 6)
    }
  })

  test('the neighbours of the app at rest are out of view until the strip moves toward them', () => {
    const inView = (pose: { progress: number; slot: number }) =>
      [0, 1, 2, 3, 4].filter((slot) =>
        cardInView(APP, placeCard(APP, { ...pose, zoom: 0, y: 0 }, slot)),
      )
    expect(inView({ progress: 0, slot: 2 })).toEqual([2])
    expect(inView({ progress: 0, slot: 1.999 })).toEqual([1, 2])
    expect(inView({ progress: 0, slot: 2.001 })).toEqual([2, 3])
    expect(inView({ progress: 1, slot: 2 })).toEqual([1, 2, 3])
  })
})
