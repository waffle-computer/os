import { expect, test } from 'bun:test'
import { DesktopClock } from '../../src/ui/shell/frame-clock'
import { BatchedOutput } from '../../src/wm'
import { FakeDocument, FakeEvent } from './wm/fake-dom'

function clockPage() {
  const doc = new FakeDocument()
  const frames = new Map<number, () => void>()
  let handle = 0
  Object.assign(doc.defaultView, {
    requestAnimationFrame(run: () => void) {
      frames.set(++handle, run)
      return handle
    },
    cancelAnimationFrame(id: number) {
      frames.delete(id)
    },
  })
  return {
    doc: doc as unknown as Document,
    frames,
    visibility(hidden: boolean) {
      Object.assign(doc, { hidden })
      doc.body.dispatchEvent(new FakeEvent('visibilitychange'))
    },
    tick() {
      const batch = Array.from(frames.values())
      frames.clear()
      for (const run of batch) run()
    },
    observers: () => doc.body.listenerCount('visibilitychange'),
  }
}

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
