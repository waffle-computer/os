import { describe, expect, test } from 'bun:test'
import { CompositorHost, type CompositorWmPort } from '../../../src/compositor/host'
import {
  WorkerInType,
  WorkerOutType,
  type WorkerOutMessage,
} from '../../../src/compositor/worker-protocol'
import { DesktopClock } from '../../../src/ui/shell/frame-clock'
import { installHostGlobals } from './host-harness'
import { createClockPage, createTestCompositorChannels } from './multi-output-helpers'

function setupHost(openerNow: () => number) {
  const main = createClockPage(openerNow)
  const container = main.fakeDoc.createElement('div')
  const overlay = main.fakeDoc.createElement('div')
  main.fakeDoc.body.append(container, overlay)
  const clock = new DesktopClock(main.doc)
  const { posted, worker, wayland, closeChannels } = createTestCompositorChannels()
  const wm: CompositorWmPort = {
    run() {},
    registerMount() {},
    unregisterMount() {},
    registerLayerElement() {},
    adopt: () => false,
    placeOf: () => null,
    clock,
  }
  const host = new CompositorHost({
    container: container as unknown as HTMLElement,
    overlayRoot: overlay as unknown as HTMLElement,
    wm,
    wayland,
    createWorker: () => worker,
  })
  const receive = (data: WorkerOutMessage) =>
    worker.onmessage?.({ data } as MessageEvent<WorkerOutMessage>)
  const visibilityPosts = () =>
    posted.filter((msg) => msg.type === WorkerInType.PageVisibility).map((msg) => msg.isHidden)
  const frameTicks = () =>
    posted.filter((msg) => msg.type === WorkerInType.FrameTick).map((msg) => msg.timestampMs)
  const dispose = () => {
    host.dispose()
    closeChannels()
  }
  return { main, clock, host, posted, receive, visibilityPosts, frameTicks, dispose }
}

describe('CompositorHost dual-clock and hidden-Main liveness', () => {
  installHostGlobals()

  test('visible B with hidden A keeps PageVisibility visible and drives FrameTick on B with opener timebase', () => {
    let openerTime = 10_000
    const h = setupHost(() => openerTime)
    const side = createClockPage(() => 25)
    const sideAbort = new AbortController()

    try {
      expect(h.visibilityPosts()).toEqual([false])
      h.clock.watch(side.doc, sideAbort.signal)

      // Hide Main while secondary desktop B stays visible.
      h.main.visibility(true)
      expect(h.visibilityPosts()).toEqual([false])

      // Request a guest frame tick -> must schedule on B (not Main) and emit opener's timebase.
      h.receive({ type: WorkerOutType.FrameTickNeeded })
      expect(h.main.frames.size).toBe(0)
      expect(side.frames.size).toBe(1)

      openerTime = 10_016
      side.tick()
      expect(h.frameTicks()).toEqual([10_016])

      // Hiding both A and B reports PageVisibility hidden.
      side.visibility(true)
      expect(h.visibilityPosts()).toEqual([false, true])

      // Showing B again reports PageVisibility visible and resumes FrameTick on B.
      side.visibility(false)
      expect(h.visibilityPosts()).toEqual([false, true, false])
      h.receive({ type: WorkerOutType.FrameTickNeeded })
      expect(side.frames.size).toBe(1)
      openerTime = 10_032
      side.tick()
      expect(h.frameTicks()).toEqual([10_016, 10_032])

      // Detaching B while A is still hidden immediately reports PageVisibility hidden.
      sideAbort.abort()
      expect(h.visibilityPosts()).toEqual([false, true, false, true])
    } finally {
      sideAbort.abort()
      h.dispose()
    }
  })

  test('retires pending FrameTick callback by identity across A -> B -> A and cancels cleanly on dispose', () => {
    let openerTime = 4000
    const h = setupHost(() => openerTime)
    const side = createClockPage(() => 10)
    const sideAbort = new AbortController()

    try {
      h.clock.watch(side.doc, sideAbort.signal)
      h.receive({ type: WorkerOutType.FrameTickNeeded })
      const staleMainTick = h.main.frames.get(1)!

      // Switch A -> B -> A with colliding rAF handle number 1.
      h.main.visibility(true)
      expect(side.frames.size).toBe(1)
      h.main.resetHandle()
      h.main.visibility(false)
      expect(h.main.frames.size).toBe(1)

      // Stale A callback must be ignored; live A callback fires once monotonically.
      staleMainTick()
      expect(h.frameTicks()).toEqual([])
      openerTime = 4016
      h.main.tick()
      expect(h.frameTicks()).toEqual([4016])

      // Pending tick is cancelled and visibility listeners cleaned up on dispose.
      h.receive({ type: WorkerOutType.FrameTickNeeded })
      expect(h.main.frames.size).toBe(1)
      sideAbort.abort()
      h.dispose()
      expect(h.main.frames.size).toBe(0)
      expect(h.main.observers()).toBe(0)
    } finally {
      sideAbort.abort()
      h.dispose()
    }
  })
})
