import { describe, expect, test } from 'bun:test'
import { Spring, SpringPreset } from '../../../src/wm/view/spring'
import { StripMotion } from '../../../src/wm/view/strip'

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
    expect(motion.pose).toEqual({ progress: 1, zoom: 0, morph: 1, slot: 1, y: 0 })
  })

  test('cards head from where they were drawn into their places in a new order', () => {
    const motion = new StripMotion()
    motion.jump({ progress: 1, slot: 1 })
    const prev = ['a', 'b', 'c']
    const next = ['b', 'd', 'a']
    const drawn = (order: readonly string[], id: string | null) =>
      (id === null ? order.length : order.indexOf(id)) + motion.away(id).aside - motion.slot.value
    const cards = ['a', 'b', null]
    const before = cards.map((id) => drawn(prev, id))
    motion.reorder(prev, next, -1)
    expect(cards.map((id) => drawn(next, id))).toEqual(before)
    expect(motion.away('d').aside).toBe(0)
    expect(motion.resting).toBe(false)
    run(motion)
    expect(cards.map((id) => drawn(next, id))).toEqual([2, 0, 3])
    expect(motion.resting).toBe(true)
  })

  test('a card on its way somewhere keeps its speed when the order changes again', () => {
    const motion = new StripMotion()
    motion.reorder(['a', 'b'], ['b', 'a'], 0)
    motion.step(50)
    const aside = motion.asides.get('a')!
    const { value, velocity } = aside
    expect(velocity).toBeGreaterThan(0)
    motion.reorder(['b', 'a'], ['a', 'b'], 0)
    expect(aside.value).toBeCloseTo(value + 1, 9)
    expect(aside.velocity).toBe(velocity)
  })

  test('a card picked up is raised until it has landed, and not when it moves again', () => {
    const motion = new StripMotion()
    motion.pickUp('a')
    run(motion)
    expect(motion.raised).toBe('a')
    motion.raises.of('a').retarget(0)
    // However far it still has to go.
    motion.asides.of('a').value = 1e6
    while (motion.raises.has('a')) motion.step(16)
    expect(motion.raised).toBe('a')
    run(motion)
    expect(motion.raised).toBeNull()
    motion.lifts.of('a').jump(-50)
    motion.step(16)
    expect(motion.raised).toBeNull()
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
