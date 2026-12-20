import { afterEach, beforeEach, expect, test } from 'bun:test'
import { FrameTicker } from '../../../src/compositor/tree/frame-ticker'
import { DesktopClock } from '../../../src/ui/shell/frame-clock'
import { createClockPage } from './multi-output-helpers'

interface FakeRafHarness {
  readonly pendingCount: () => number
  readonly pendingIds: () => number[]
  readonly runAllWithMicrotasks: (timestamp: number) => Promise<void>
  readonly setTimeline: (value: number | null) => void
  readonly setNow: (value: number) => void
  readonly restore: () => void
}

function installFakeRaf(): FakeRafHarness {
  const origRaf = globalThis.requestAnimationFrame
  const origCancel = globalThis.cancelAnimationFrame
  const hadDoc = Object.prototype.hasOwnProperty.call(globalThis, 'document')
  const origDocDesc = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const origNow = performance.now.bind(performance)

  let nextId = 1
  const callbacks = new Map<number, FrameRequestCallback>()
  let timeline: number | null = null
  let nowMs = 0

  globalThis.requestAnimationFrame = (cb: FrameRequestCallback): number => {
    const id = nextId++
    callbacks.set(id, cb)
    return id
  }
  globalThis.cancelAnimationFrame = (id: number): void => {
    callbacks.delete(id)
  }
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      timeline: {
        get currentTime() {
          return timeline
        },
      },
    },
  })
  performance.now = () => nowMs

  return {
    pendingCount: () => callbacks.size,
    pendingIds: () => Array.from(callbacks.keys()),
    runAllWithMicrotasks: async (timestamp: number) => {
      const batch = Array.from(callbacks.entries())
      callbacks.clear()
      for (const [, cb] of batch) {
        cb(timestamp)
        // HTML/WebIDL runs a microtask checkpoint after each individual rAF callback.
        await Promise.resolve()
        await Promise.resolve()
      }
    },
    setTimeline: (value: number | null) => {
      timeline = value
    },
    setNow: (value: number) => {
      nowMs = value
    },
    restore: () => {
      globalThis.requestAnimationFrame = origRaf
      globalThis.cancelAnimationFrame = origCancel
      if (hadDoc && origDocDesc) Object.defineProperty(globalThis, 'document', origDocDesc)
      else Reflect.deleteProperty(globalThis, 'document')
      performance.now = origNow
    },
  }
}

let raf: FakeRafHarness

beforeEach(() => {
  raf = installFakeRaf()
})

afterEach(() => {
  raf.restore()
})

test('coalesces two cold roots calling flushNow() in the same rAF across microtask checkpoints', async () => {
  const ticks: number[] = []
  const ticker = new FrameTicker((ts) => ticks.push(ts))
  try {
    raf.setTimeline(100)
    raf.setNow(105)
    requestAnimationFrame(() => ticker.flushNow())
    requestAnimationFrame(() => ticker.flushNow())

    await raf.runAllWithMicrotasks(100)
    expect(ticks).toEqual([100])

    // Advancing to the next animation frame allows a fresh flush.
    raf.setTimeline(116.7)
    raf.setNow(118)
    requestAnimationFrame(() => ticker.flushNow())
    await raf.runAllWithMicrotasks(116.7)
    expect(ticks).toEqual([100, 117])
  } finally {
    ticker.dispose()
  }
})

test('schedule() rAF running before flushNow() in the same frame emits once and preserves next-frame rAF', async () => {
  const ticks: number[] = []
  const ticker = new FrameTicker((ts) => {
    ticks.push(ts)
    if (ticks.length === 1) ticker.schedule()
  })
  try {
    raf.setTimeline(200)
    raf.setNow(205)
    ticker.schedule()
    requestAnimationFrame(() => ticker.flushNow())

    await raf.runAllWithMicrotasks(200)
    expect(ticks).toEqual([200])
    expect(raf.pendingCount()).toBe(1)

    raf.setTimeline(216.6)
    await raf.runAllWithMicrotasks(216.6)
    expect(ticks).toEqual([200, 217])
    expect(raf.pendingCount()).toBe(0)
  } finally {
    ticker.dispose()
  }
})

test('flushNow() cancels an already-pending schedule() rAF and emits once', async () => {
  const ticks: number[] = []
  const ticker = new FrameTicker((ts) => ticks.push(ts))
  try {
    raf.setTimeline(300)
    ticker.schedule()
    expect(raf.pendingCount()).toBe(1)

    ticker.flushNow()
    expect(raf.pendingCount()).toBe(0)
    await Promise.resolve()
    expect(ticks).toEqual([300])
  } finally {
    ticker.dispose()
  }
})

test('schedule() called while a flushNow() microtask is pending does not leak an extra rAF', async () => {
  const ticks: number[] = []
  const ticker = new FrameTicker((ts) => ticks.push(ts))
  try {
    raf.setTimeline(400)
    ticker.flushNow()
    ticker.schedule()
    expect(raf.pendingCount()).toBe(0)

    await Promise.resolve()
    expect(ticks).toEqual([400])
    expect(raf.pendingCount()).toBe(0)

    // After the microtask finishes, schedule() registers the next rAF normally.
    ticker.schedule()
    expect(raf.pendingCount()).toBe(1)
    raf.setTimeline(416.6)
    await raf.runAllWithMicrotasks(416.6)
    expect(ticks).toEqual([400, 417])
  } finally {
    ticker.dispose()
  }
})

test('timestamps remain monotonically non-decreasing across heavy cold installs and fallback performance.now()', async () => {
  const ticks: number[] = []
  const ticker = new FrameTicker((ts) => ticks.push(ts))
  try {
    // Timeline absent: flushNow() falls back to performance.now() after heavy cold work.
    raf.setTimeline(null)
    raf.setNow(550)
    ticker.flushNow()
    await Promise.resolve()
    expect(ticks).toEqual([550])

    // Wait for macrotask latch reset, then run next rAF with an earlier frame-begin timestamp.
    await new Promise((resolve) => setTimeout(resolve, 5))
    ticker.schedule()
    await raf.runAllWithMicrotasks(533)
    expect(ticks).toEqual([550, 550])

    ticker.schedule()
    await raf.runAllWithMicrotasks(566.6)
    expect(ticks).toEqual([550, 550, 567])
  } finally {
    ticker.dispose()
  }
})

test('dispose() clears pending reset timer, rAF, and queued flush microtask', async () => {
  const ticks: number[] = []
  const ticker = new FrameTicker((ts) => ticks.push(ts))
  raf.setTimeline(600)
  ticker.flushNow()
  ticker.dispose()
  await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 5))
  expect(ticks).toEqual([])
  expect(raf.pendingCount()).toBe(0)
})

test('unified DesktopClock preserves hidden-Main liveness, opener timebase, and cold flushNow() coalescing', async () => {
  let openerTime = 10_000
  const main = createClockPage(() => openerTime)
  const side = createClockPage(() => 25)
  const sideAbort = new AbortController()
  const clock = new DesktopClock(main.doc)
  const ticks: number[] = []
  const ticker = new FrameTicker((ts) => ticks.push(ts), clock, main.doc)

  try {
    clock.watch(side.doc, sideAbort.signal)
    main.visibility(true)

    // Steady schedule() runs on visible secondary B and emits opener's timebase.
    ticker.schedule()
    expect(main.frames.size).toBe(0)
    expect(side.frames.size).toBe(1)

    // Cold flushNow() cancels the pending clock rAF on B and coalesces a second flushNow().
    openerTime = 10_016.4
    ticker.flushNow()
    expect(side.frames.size).toBe(0)
    ticker.schedule()
    expect(side.frames.size).toBe(0)
    await Promise.resolve()
    expect(ticks).toEqual([10_016])

    // Second cold flush in the same frame is coalesced before the macrotask latch clears.
    openerTime = 10_018
    ticker.flushNow()
    await Promise.resolve()
    expect(ticks).toEqual([10_016])

    // Wait for macrotask latch reset, then schedule on B and verify monotonicity.
    await new Promise((resolve) => setTimeout(resolve, 5))
    ticker.schedule()
    expect(side.frames.size).toBe(1)
    openerTime = 10_033.2
    side.tick()
    expect(ticks).toEqual([10_016, 10_033])

    // Dispose cancels any pending clock rAF on B cleanly.
    ticker.schedule()
    expect(side.frames.size).toBe(1)
    ticker.dispose()
    expect(side.frames.size).toBe(0)
  } finally {
    sideAbort.abort()
    ticker.dispose()
  }
})
