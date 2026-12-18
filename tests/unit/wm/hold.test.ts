import { describe, expect, test } from 'bun:test'
import { SwipeConst } from '../../../src/wm/sensors/swipe'
import {
  GestureEndKind,
  GestureSensor,
  type GestureClock,
  type GestureHandler,
} from '../../../src/wm/sensors/gesture'
import { FakeDocument, FakeEvent, type FakeElement } from './fake-dom'
import { ManualClock } from './harness'
import { pointer } from './phone-harness'

const PICKED_UP = 'hold'
const AT = { x: 100, y: 300 }

interface Surface {
  readonly el: FakeElement
  readonly doc: FakeDocument
  readonly frames: ManualClock
  readonly sensor: GestureSensor
  /** What the press reported, in order. */
  readonly log: string[]
  readonly holdMs: number[]
}

function surface(hold?: GestureHandler['hold']): Surface {
  const doc = new FakeDocument()
  const el = doc.createElement('div')
  doc.body.append(el)
  const frames = new ManualClock()
  const log: string[] = []
  const holdMs: number[] = []
  const clock: GestureClock = {
    requestFrame: (callback) => frames.requestFrame(callback),
    cancelFrame: (handle) => frames.cancelFrame(handle),
    setTimer: (callback, ms) => {
      holdMs.push(ms)
      return doc.defaultView.setTimeout(callback)
    },
    clearTimer: (handle) => doc.defaultView.clearTimeout(handle),
  }
  const handler: GestureHandler = {
    press: () => true,
    start: (axis) => log.push(axis),
    move: (dx, dy) => log.push(`${dx},${dy}`),
    end: ({ kind }) => log.push(kind),
  }
  if (hold) handler.hold = hold
  const abort = new AbortController()
  const sensor = new GestureSensor(el as unknown as HTMLElement, handler, clock, abort.signal)
  return { el, doc, frames, sensor, log, holdMs }
}

/** A surface that picks up whatever is held on it. */
function holding(): Surface {
  const s: Surface = surface((x, y) => {
    s.log.push(`${PICKED_UP} ${x},${y}`)
    return true
  })
  return s
}

function press(s: Surface): void {
  s.el.dispatchEvent(pointer('pointerdown', AT, 0))
}

/** The pointer is `dx`, `dy` px from the press. */
function move(s: Surface, dx: number, dy: number, type = 'pointermove'): void {
  s.doc.body.dispatchEvent(pointer(type, { x: AT.x + dx, y: AT.y + dy }, 100))
}

function rest(s: Surface): void {
  s.doc.defaultView.runTimers()
  s.frames.tick()
}

describe('Holding a press', () => {
  test('picks up after 400 ms, and drags from where the finger is then', () => {
    const s = holding()
    press(s)
    expect(s.holdMs).toEqual([SwipeConst.HoldMs])
    move(s, 3, 4)
    expect(s.sensor.dragging).toBe(false)
    rest(s)
    expect(s.sensor.dragging).toBe(true)
    move(s, 13, 4)
    move(s, 13, 4, 'pointerup')
    expect(s.log).toEqual([`${PICKED_UP} 103,304`, '10,0', '10,0', GestureEndKind.Release])
  })

  test('a press becomes one thing only: a drag, a tap or a hold', () => {
    const drags = [
      { dx: SwipeConst.AxisIntentPx, dy: 0, axis: 'x' },
      { dx: 0, dy: -SwipeConst.AxisIntentPx, axis: 'y' },
    ]
    for (const { dx, dy, axis } of drags) {
      const s = holding()
      press(s)
      move(s, dx, dy)
      rest(s)
      move(s, dx, dy, 'pointerup')
      expect(s.log).toEqual([axis, `${dx},${dy}`, `${dx},${dy}`, GestureEndKind.Release])
    }
    const tapped = holding()
    press(tapped)
    move(tapped, 0, 0, 'pointerup')
    rest(tapped)
    expect(tapped.log).toEqual([GestureEndKind.Tap])
    const cancelled = holding()
    press(cancelled)
    move(cancelled, 0, 0, 'pointercancel')
    rest(cancelled)
    expect(cancelled.log).toEqual([GestureEndKind.Cancel])
  })

  test('a timer that runs late lets the moves and the release it overtook come first', () => {
    const dragged = holding()
    press(dragged)
    dragged.doc.defaultView.runTimers()
    move(dragged, -20, 0)
    dragged.frames.tick()
    expect(dragged.log).toEqual(['x', '-20,0'])

    const tapped = holding()
    press(tapped)
    tapped.doc.defaultView.runTimers()
    move(tapped, 0, 0, 'pointerup')
    tapped.frames.tick()
    expect(tapped.log).toEqual([GestureEndKind.Tap])
  })

  test('a refused hold is still a press', () => {
    const s = surface(() => false)
    press(s)
    rest(s)
    expect(s.sensor.dragging).toBe(false)
    move(s, 20, 0)
    move(s, 20, 0, 'pointerup')
    expect(s.log).toEqual(['x', '20,0', '20,0', GestureEndKind.Release])
  })

  test('the click after a hold is eaten, and the browser shows no menu during one', () => {
    const s = holding()
    let clicks = 0
    s.el.addEventListener('click', () => clicks++)
    const menu = () => {
      const event = new FakeEvent('contextmenu')
      s.el.dispatchEvent(event)
      return event.defaultPrevented
    }
    press(s)
    rest(s)
    expect(menu()).toBe(true)
    move(s, 0, 0, 'pointerup')
    s.el.dispatchEvent(new FakeEvent('click', { detail: 1 }))
    expect(clicks).toBe(0)
    expect(menu()).toBe(false)
  })

  test('a surface that asks for no hold never waits for one', () => {
    const s = surface()
    press(s)
    expect(s.holdMs).toEqual([])
    const event = new FakeEvent('contextmenu')
    s.el.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
    move(s, 0, 0, 'pointerup')
    expect(s.log).toEqual([GestureEndKind.Tap])
  })
})
