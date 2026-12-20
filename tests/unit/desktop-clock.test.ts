import { expect, test } from 'bun:test'
import { DesktopClock } from '../../src/ui/shell/frame-clock'
import { BatchedOutput } from '../../src/wm'
import { createClockPage as clockPage } from './compositor/multi-output-helpers'

test('pending frames change clocks without reordering, duplicating, or losing explicit flushes', () => {
  const main = clockPage()
  const first = clockPage()
  const second = clockPage()
  const clock = new DesktopClock(main.doc)
  const output = new BatchedOutput(0, clock)
  const delivered: number[] = []
  const a = new AbortController()
  const b = new AbortController()
  output.subscribe((value) => delivered.push(value), b.signal)
  expect(main.observers()).toBe(0)
  output.set(1)
  const stale = main.frames.get(1)!
  clock.watch(first.doc, a.signal)
  clock.watch(second.doc, b.signal)
  main.visibility(true)
  expect(main.frames.size).toBe(0)
  expect(first.frames.size).toBe(1)
  stale()
  output.set(2)
  a.abort()
  expect(first.observers()).toBe(0)
  expect(first.frames.size).toBe(0)
  expect(second.frames.size).toBe(1)
  second.tick()
  expect(delivered).toEqual([2])
  output.set(3)
  main.visibility(false)
  expect(second.frames.size).toBe(0)
  output.flush()
  expect(main.frames.size).toBe(0)
  expect(delivered).toEqual([2, 3])
  main.visibility(true)
  const handle = clock.requestFrame(() => delivered.push(4))
  b.abort()
  expect(main.observers()).toBe(0)
  expect(main.frames.size).toBe(1)
  clock.cancelFrame(handle)
  main.tick()
  expect(delivered).toEqual([2, 3])
})

test('retires pending callbacks by identity before switching A -> B -> A even with reused rAF handles', () => {
  const main = clockPage()
  const side = clockPage()
  const clock = new DesktopClock(main.doc)
  const sideAbort = new AbortController()
  clock.watch(side.doc, sideAbort.signal)

  let calls = 0
  clock.requestFrame(() => {
    calls++
  })
  const staleA = main.frames.get(1)!
  main.visibility(true)
  expect(main.frames.size).toBe(0)
  expect(side.frames.size).toBe(1)

  // Force handle reuse on main when returning from side.
  main.resetHandle()
  main.visibility(false)
  expect(side.frames.size).toBe(0)
  expect(main.frames.size).toBe(1)

  // The stale A callback has the same handle number (1) but a retired identity token.
  staleA()
  expect(calls).toBe(0)
  main.tick()
  expect(calls).toBe(1)
  sideAbort.abort()
})

test('uses a monotonic opener timebase even while a secondary document drives frames', () => {
  let openerTime = 5000
  const main = clockPage(() => openerTime)
  const side = clockPage(() => 42)
  const clock = new DesktopClock(main.doc)
  const sideAbort = new AbortController()
  clock.watch(side.doc, sideAbort.signal)

  main.visibility(true)
  expect(clock.now()).toBe(5000)
  openerTime = 4900
  expect(clock.now()).toBe(5000)
  openerTime = 5016
  expect(clock.now()).toBe(5016)
  sideAbort.abort()
})

test('reports hidden only when no attached desktop is visible and recomputes on attach/detach', () => {
  const main = clockPage()
  const side = clockPage()
  const clock = new DesktopClock(main.doc)
  const sub = new AbortController()
  const history: boolean[] = []

  clock.subscribeVisibility((isHidden) => history.push(isHidden), sub.signal)
  expect(clock.isHidden).toBe(false)
  expect(main.observers()).toBe(1)

  const sideAbort = new AbortController()
  clock.watch(side.doc, sideAbort.signal)
  main.visibility(true)
  expect(clock.isHidden).toBe(false)
  expect(history).toEqual([])

  side.visibility(true)
  expect(clock.isHidden).toBe(true)
  expect(history).toEqual([true])

  side.visibility(false)
  expect(clock.isHidden).toBe(false)
  expect(history).toEqual([true, false])

  // Detaching the last visible secondary desktop while Main is hidden reports hidden immediately.
  sideAbort.abort()
  expect(clock.isHidden).toBe(true)
  expect(history).toEqual([true, false, true])

  // Attaching a fresh visible secondary desktop while Main is hidden reports visible immediately.
  const second = clockPage()
  const secondAbort = new AbortController()
  clock.watch(second.doc, secondAbort.signal)
  expect(clock.isHidden).toBe(false)
  expect(history).toEqual([true, false, true, false])

  secondAbort.abort()
  expect(clock.isHidden).toBe(true)
  expect(history).toEqual([true, false, true, false, true])

  sub.abort()
  expect(main.observers()).toBe(0)
})

test('evicts revoked or closed secondary documents without throwing and falls back cleanly', () => {
  const main = clockPage()
  const revoked = clockPage()
  const closed = clockPage()
  const backup = clockPage()
  const clock = new DesktopClock(main.doc)
  const sub = new AbortController()
  const history: boolean[] = []
  clock.subscribeVisibility((isHidden) => history.push(isHidden), sub.signal)

  const a = new AbortController()
  const b = new AbortController()
  const c = new AbortController()
  clock.watch(revoked.doc, a.signal)
  clock.watch(closed.doc, b.signal)
  clock.watch(backup.doc, c.signal)

  // Simulate cross-origin navigation revoking `revoked.doc` and silent closure of `closed.doc`.
  Object.defineProperty(revoked.doc, 'defaultView', {
    configurable: true,
    get() {
      throw new DOMException('Blocked cross-origin access', 'SecurityError')
    },
  })
  Object.assign(closed.fakeDoc.defaultView, { closed: true })

  // Hiding Main must not throw: revoked and closed are evicted, backup drives frames and stays visible!
  let ticks = 0
  clock.requestFrame(() => {
    ticks++
  })
  main.visibility(true)
  expect(clock.isHidden).toBe(false)
  expect(history).toEqual([])
  expect(backup.frames.size).toBe(1)
  backup.tick()
  expect(ticks).toBe(1)

  // Once backup also hides, visibility transitions cleanly to hidden.
  backup.visibility(true)
  expect(clock.isHidden).toBe(true)
  expect(history).toEqual([true])

  a.abort()
  b.abort()
  c.abort()
  sub.abort()
  expect(main.observers()).toBe(0)
})

test('subscribeVisibility notifies existing listeners when a secondary closed silently', () => {
  const main = clockPage()
  const side = clockPage()
  const clock = new DesktopClock(main.doc)
  const firstSub = new AbortController()
  const secondSub = new AbortController()
  const firstHistory: boolean[] = []
  const secondHistory: boolean[] = []

  const sideAbort = new AbortController()
  clock.watch(side.doc, sideAbort.signal)
  main.visibility(true)

  clock.subscribeVisibility((isHidden) => firstHistory.push(isHidden), firstSub.signal)
  expect(clock.isHidden).toBe(false)

  // Secondary closes without firing visibilitychange or abort yet.
  Object.assign(side.fakeDoc.defaultView, { closed: true })

  clock.subscribeVisibility((isHidden) => secondHistory.push(isHidden), secondSub.signal)
  expect(clock.isHidden).toBe(true)
  expect(firstHistory).toEqual([true])
  expect(secondHistory).toEqual([])

  sideAbort.abort()
  firstSub.abort()
  secondSub.abort()
  expect(main.observers()).toBe(0)
})

test('requestFrame evicts a silently closed or detached active secondary and falls back cleanly', () => {
  const main = clockPage()
  const closed = clockPage()
  const detached = clockPage()
  const clock = new DesktopClock(main.doc)
  const a = new AbortController()
  const b = new AbortController()

  clock.watch(closed.doc, a.signal)
  clock.watch(detached.doc, b.signal)
  main.visibility(true)

  const delivered: string[] = []
  clock.requestFrame(() => delivered.push('pending'))
  expect(closed.frames.size).toBe(1)

  // Active secondary closes silently (rAF on closed window does not throw in browsers).
  Object.assign(closed.fakeDoc.defaultView, { closed: true })
  clock.requestFrame(() => delivered.push('after-close'))
  expect(closed.frames.size).toBe(0)
  expect(detached.frames.size).toBe(2)

  // Next active secondary loses its defaultView before pagehide.
  Object.assign(detached.fakeDoc, { defaultView: null })
  clock.requestFrame(() => delivered.push('after-detach'))
  expect(main.frames.size).toBe(3)

  main.tick()
  expect(delivered).toEqual(['pending', 'after-close', 'after-detach'])

  a.abort()
  b.abort()
  expect(main.observers()).toBe(0)
})

test('reading isHidden migrates pending and future frames off a silently closed active secondary', () => {
  const main = clockPage()
  const side = clockPage()
  const clock = new DesktopClock(main.doc)
  const sideAbort = new AbortController()

  clock.watch(side.doc, sideAbort.signal)
  main.visibility(true)

  const delivered: string[] = []
  clock.requestFrame(() => delivered.push('pending'))
  expect(side.frames.size).toBe(1)

  // Close the sole secondary with zero visibility listeners attached.
  Object.assign(side.fakeDoc.defaultView, { closed: true })
  expect(clock.isHidden).toBe(true)
  expect(side.frames.size).toBe(0)
  expect(main.frames.size).toBe(1)
  expect(main.observers()).toBe(0)

  // Main later becomes visible again; new and pending frames run on Main without staying stuck on side.
  main.visibility(false)
  expect(clock.isHidden).toBe(false)
  clock.requestFrame(() => delivered.push('after-visible'))
  expect(side.frames.size).toBe(0)
  expect(main.frames.size).toBe(2)

  main.tick()
  expect(delivered).toEqual(['pending', 'after-visible'])
  sideAbort.abort()
})

test('subscribeVisibility rejects if an existing listener synchronously aborts the new signal', () => {
  const main = clockPage()
  const side = clockPage()
  const clock = new DesktopClock(main.doc)
  const sideAbort = new AbortController()
  const firstSub = new AbortController()
  const secondSub = new AbortController()
  const secondCalls: boolean[] = []

  clock.watch(side.doc, sideAbort.signal)
  main.visibility(true)
  clock.subscribeVisibility(() => {
    secondSub.abort()
  }, firstSub.signal)

  Object.assign(side.fakeDoc.defaultView, { closed: true })
  expect(() => {
    clock.subscribeVisibility((hidden) => secondCalls.push(hidden), secondSub.signal)
  }).toThrow()

  // Subsequent visibility changes must not reach the aborted subscriber.
  main.visibility(false)
  expect(secondCalls).toEqual([])

  sideAbort.abort()
  firstSub.abort()
  expect(main.observers()).toBe(0)
})
