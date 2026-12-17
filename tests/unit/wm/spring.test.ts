import { describe, expect, test } from 'bun:test'
import { Spring, SpringPreset } from '../../../src/wm/view/spring'
import { GapSide, StripMotion } from '../../../src/wm/view/strip'

const FRAME_MS = 1000 / 60

/** Steps until rest; returns the values `read` saw along the way. */
function run(motion: { step(dtMs: number): boolean }, read: () => number = () => 0): number[] {
  const values: number[] = []
  for (let i = 0; i < 600; i++) {
    const moving = motion.step(FRAME_MS)
    values.push(read())
    if (!moving) return values
  }
  throw new Error('the spring never came to rest')
}

describe('Spring', () => {
  test('a critically damped spring lands exactly on its target without overshoot', () => {
    const spring = new Spring(0, SpringPreset.Gesture, 0.5)
    spring.retarget(100, 0)
    const values = run(spring, () => spring.value)
    expect(spring.value).toBe(100)
    expect(spring.velocity).toBe(0)
    expect(spring.resting).toBe(true)
    expect(Math.max(...values)).toBeLessThanOrEqual(100)
    for (let i = 1; i < values.length; i++)
      expect(values[i]!).toBeGreaterThanOrEqual(values[i - 1]!)
  })

  test('the result does not depend on the frame rate', () => {
    const coarse = new Spring(0, SpringPreset.Gesture, 0.01)
    const fine = new Spring(0, SpringPreset.Gesture, 0.01)
    coarse.retarget(100, 500)
    fine.retarget(100, 500)
    coarse.step(32)
    fine.step(16)
    fine.step(16)
    expect(fine.value).toBeCloseTo(coarse.value, 6)
    expect(fine.velocity).toBeCloseTo(coarse.velocity, 6)
  })

  test('a retarget keeps the velocity unless it is given one', () => {
    const spring = new Spring(0, SpringPreset.Gesture, 0.5)
    spring.retarget(100, 0)
    spring.step(50)
    const speed = spring.velocity
    expect(speed).toBeGreaterThan(0)
    spring.retarget(0)
    expect(spring.velocity).toBe(speed)
    spring.retarget(0, -10)
    expect(spring.velocity).toBe(-10)
  })

  test('a fling toward the target overshoots an underdamped spring and still rests on it', () => {
    const spring = new Spring(0, { dampingRatio: 0.5, stiffness: 400 }, 0.1)
    spring.retarget(10, 2000)
    const values = run(spring, () => spring.value)
    expect(Math.max(...values)).toBeGreaterThan(10)
    expect(spring.value).toBe(10)
  })

  test('an overdamped ratio is clamped to critical', () => {
    const spring = new Spring(0, { dampingRatio: 4, stiffness: 800 }, 0.5)
    const critical = new Spring(0, SpringPreset.Gesture, 0.5)
    spring.retarget(100, 0)
    critical.retarget(100, 0)
    spring.step(100)
    critical.step(100)
    expect(spring.value).toBeCloseTo(critical.value, 9)
  })
})

describe('StripMotion', () => {
  test('settles every spring and keeps the pose until it does', () => {
    const motion = new StripMotion()
    motion.jump({ progress: 0, slot: 2 })
    expect(motion.resting).toBe(true)
    motion.settle({ progress: 1, slot: 1 }, { progress: 0, slot: 0, y: 0 })
    expect(motion.resting).toBe(false)
    run(motion)
    expect(motion.pose).toEqual({ progress: 1, slot: 1, y: 0 })
  })

  test('a closing gap moves only the cards on its side and closes', () => {
    const motion = new StripMotion()
    motion.closeGap(2, GapSide.After, 250)
    expect(motion.gapOffset(1)).toBe(0)
    expect(motion.gapOffset(2)).toBe(250)
    expect(motion.resting).toBe(false)
    run(motion)
    expect(motion.gapOffset(2)).toBe(0)
    motion.closeGap(2, GapSide.Before, 250)
    expect(motion.gapOffset(1)).toBe(-250)
    expect(motion.gapOffset(2)).toBe(0)
  })

  test('a shift moves the centred slot with its cards, value and target alike', () => {
    const motion = new StripMotion()
    motion.jump({ progress: 1, slot: 3 })
    motion.settle({ progress: 1, slot: 2 }, null)
    motion.shift(-1)
    expect(motion.slot.value).toBe(2)
    expect(motion.slot.target).toBe(1)
  })
})
