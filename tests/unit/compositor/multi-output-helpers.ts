import type { WorkerPort } from '../../../src/compositor/host'
import type { WorkerInMessage } from '../../../src/compositor/worker-protocol'
import type { WaylandRuntimePort } from '../../../src/session/wayland'
import { FakeDocument, FakeEvent } from '../wm/fake-dom'
import { FakeDisplay } from './fake-display'

export interface ClockPage {
  readonly fakeDoc: FakeDocument
  readonly doc: Document
  readonly frames: Map<number, () => void>
  resetHandle(): void
  visibility(hidden: boolean): void
  tick(): void
  observers(): number
}

export function createClockPage(now: () => number = () => 0): ClockPage {
  const doc = new FakeDocument()
  const frames = new Map<number, () => void>()
  let handle = 0
  Object.assign(doc.defaultView, {
    performance: { now },
    requestAnimationFrame(run: () => void) {
      frames.set(++handle, run)
      return handle
    },
    cancelAnimationFrame(id: number) {
      frames.delete(id)
    },
  })
  return {
    fakeDoc: doc,
    doc: doc as unknown as Document,
    frames,
    resetHandle() {
      handle = 0
    },
    visibility(hidden: boolean) {
      Object.assign(doc, { hidden, visibilityState: hidden ? 'hidden' : 'visible' })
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

export function createTestCompositorChannels() {
  const display = new FakeDisplay()
  const posted: WorkerInMessage[] = []
  const worker: WorkerPort = {
    onmessage: null,
    onerror: null,
    postMessage: (msg) => posted.push(msg),
    terminate() {},
  }
  const channelA = new MessageChannel()
  const channelB = new MessageChannel()
  const wayland: WaylandRuntimePort = {
    listenerPort: channelA.port1,
    readRectsPort: channelB.port1,
    createKeymap: () => Promise.resolve('keymap'),
    openDisplay: () => Promise.resolve(display),
    close: () => Promise.resolve(),
    onGpuClientOpen: () => () => {},
  }
  const closeChannels = () => {
    channelA.port1.close()
    channelA.port2.close()
    channelB.port1.close()
    channelB.port2.close()
  }
  return { display, posted, worker, wayland, closeChannels }
}
