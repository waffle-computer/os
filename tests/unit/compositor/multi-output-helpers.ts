import type { Platform } from '@shaulavo/hotkeys'
import {
  CompositorHost,
  type CompositorDesktop,
  type CompositorWmPort,
  type WorkerPort,
} from '../../../src/compositor/host'
import {
  WorkerInType,
  WorkerOutType,
  type WorkerInMessage,
  type WorkerOutMessage,
} from '../../../src/compositor/worker-protocol'
import type { WaylandRuntimePort } from '../../../src/session/wayland'
import { DEFAULT_VIEWPORT, WmCommandKind, WmEngine, type WmCommand } from '../../../src/wm'
import { FakeDocument, FakeEvent } from '../wm/fake-dom'
import { ManualClock } from '../wm/harness'
import { FakeDisplay } from './fake-display'
import { commitOf, makeRegistration, makeShmCommit } from './host-harness'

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

export const SIDE_OUTPUT = 'desktop-2'

export function setupMultiDesktopHostEnv(options?: { readonly platform?: Platform }) {
  const mainDoc = Reflect.get(globalThis, 'document') as unknown as FakeDocument
  const [container, mainOverlay] = [mainDoc.createElement('div'), mainDoc.createElement('main')]
  mainDoc.body.append(container, mainOverlay)
  const sideDoc = new FakeDocument()
  const sideOverlay = sideDoc.createElement('main')
  sideDoc.body.append(sideOverlay)
  const sideAbort = new AbortController()
  const desktopB: CompositorDesktop = {
    id: SIDE_OUTPUT,
    area: { width: 800, height: 600 },
    lifetime: sideAbort.signal,
    overlayRoot: sideOverlay as unknown as HTMLElement,
  }

  const { display, posted, worker, wayland, closeChannels } = createTestCompositorChannels()
  const errors: string[] = []
  const mounts = new Map<string, HTMLElement>()
  const engine = new WmEngine(
    {
      configure() {},
      focusChanged() {},
      focusRefreshed() {},
      closeRequested() {},
      layerDismissed() {},
      arranged() {},
    },
    { clock: new ManualClock(), viewport: DEFAULT_VIEWPORT },
  )
  engine.run([{ kind: WmCommandKind.AttachOutput, id: SIDE_OUTPUT, viewport: DEFAULT_VIEWPORT }])

  const wm: CompositorWmPort = {
    run: (commands: readonly WmCommand[]) => engine.run(commands),
    registerMount: (id, el) => mounts.set(id, el),
    unregisterMount: (id, el) => {
      if (mounts.get(id) === el) mounts.delete(id)
    },
    registerLayerElement() {},
    adopt: () => false,
    placeOf: (id) => (mounts.has(id) ? { now: { x: 40, y: 40 }, atRest: { x: 40, y: 40 } } : null),
    observeDesktops: (listener) => listener(desktopB),
    outputOf: (id) => engine.get(id)?.output,
  }

  const host = new CompositorHost({
    container: container as unknown as HTMLElement,
    overlayRoot: mainOverlay as unknown as HTMLElement,
    wm,
    wayland,
    output: { width: 1280, height: 720 },
    platform: options?.platform,
    onError: (msg) => errors.push(msg),
    createWorker: () => worker,
  })

  const receive = (data: WorkerOutMessage) =>
    worker.onmessage?.({ data } as MessageEvent<WorkerOutMessage>)
  const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
  const mapShmWindow = async (width = 200, height = 150, surfaceId = 10, toplevelId = 20) => {
    receive({
      type: WorkerOutType.ToplevelRegistered,
      registration: makeRegistration({ surfaceId, toplevelId }),
    })
    receive(commitOf(makeShmCommit(width, height, { surfaceId })))
    await flush()
  }
  const fullRefreshes = () =>
    posted.filter((msg) => msg.type === WorkerInType.SurfaceFullRefresh).map((m) => m.surfaceId)
  const dispose = () => {
    sideAbort.abort()
    host.dispose()
    closeChannels()
  }

  return {
    mainDoc,
    asMainDoc: mainDoc as unknown as Document,
    sideDoc,
    asSideDoc: sideDoc as unknown as Document,
    sideAbort,
    display,
    posted,
    errors,
    mounts,
    engine,
    host,
    receive,
    flush,
    mapShmWindow,
    fullRefreshes,
    dispose,
  }
}
