import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { CompositorHost, type WorkerPort } from '../../../src/compositor/host'
import type { ToplevelStateSnapshot } from '../../../src/compositor/ports'
import {
  PixelFormatName,
  WorkerOutType,
  type SurfaceCommitPayload,
  type WorkerOutMessage,
} from '../../../src/compositor/worker-protocol'
import type {
  DisplayHost,
  DisplayHostGpuBinding,
  DisplayHostGpuClient,
  DisplayHostSurface,
  WaylandRuntimePort,
} from '../../../src/session/wayland'
import { WindowTree, WmEventKind, type WmHostEvent } from '../../../src/wm'
import { FakeDocument, stubGlobalWindow } from '../wm/fake-dom'

interface HostHarness {
  readonly host: CompositorHost
  readonly tree: WindowTree<HTMLElement>
  readonly events: WmHostEvent<HTMLElement>[]
  readonly updateCalls: number[]
  readonly presentCount: () => number
  readonly deliver: (message: WorkerOutMessage) => void
  readonly openGpuClient: (client: DisplayHostGpuClient) => void
  readonly flush: () => Promise<void>
  readonly dispose: () => void
}

function makeSnapshot(patch: Partial<ToplevelStateSnapshot> = {}): ToplevelStateSnapshot {
  return {
    connectionGen: 1,
    surfaceId: 10,
    surfaceIncarnation: 1,
    toplevelId: 20,
    title: 'demo-app',
    appId: 'org.waffle.demo',
    parentToplevelId: null,
    minWidth: 160,
    minHeight: 120,
    maxWidth: 0,
    maxHeight: 0,
    maximized: false,
    fullscreen: false,
    minimized: false,
    ...patch,
  }
}

function makeShmCommit(
  width: number,
  height: number,
  patch: Partial<SurfaceCommitPayload> = {},
): SurfaceCommitPayload {
  return {
    connectionGen: 1,
    surfaceId: 10,
    surfaceIncarnation: 1,
    commitSeq: 1,
    unmapped: false,
    logicalWidth: width,
    logicalHeight: height,
    bufferWidth: width,
    bufferHeight: height,
    format: PixelFormatName.Xrgb8888,
    fullFrame: true,
    pixels: new ArrayBuffer(width * height * 4),
    packedRects: [],
    inputRegion: null,
    subsurfacesBelow: [],
    subsurfacesAbove: [],
    windowGeometry: null,
    hasFrameCallbacks: false,
    ...patch,
  }
}

function createHostHarness(): HostHarness {
  const doc = new FakeDocument()
  const container = doc.createElement('div')
  const overlayRoot = doc.createElement('div')
  const tree = new WindowTree<HTMLElement>()
  const events: WmHostEvent<HTMLElement>[] = []
  const abort = new AbortController()
  tree.subscribe((ev) => events.push(ev), abort.signal)

  const updateCalls: number[] = []
  const origUpdate = tree.updateWindow.bind(tree)
  tree.updateWindow = (id, patch) => {
    updateCalls.push(1)
    return origUpdate(id, patch)
  }

  let onGpuClientOpen: ((client: DisplayHostGpuClient) => void) | null = null
  let nextSurfaceId = 1
  let presents = 0
  const display: DisplayHost = {
    createSurface(): DisplayHostSurface {
      const id = nextSurfaceId++
      return {
        id,
        async presentShm() {
          presents++
        },
        unmap() {},
        dispose() {},
      }
    },
    async stageRevision(group, revision) {
      return { group, revision, latchedRevision: revision, applied: true }
    },
  }

  const channelA = new MessageChannel()
  const channelB = new MessageChannel()
  const wayland: WaylandRuntimePort = {
    listenerPort: channelA.port1,
    readRectsPort: channelB.port1,
    keymapHandle: null,
    keymapSize: 0,
    openDisplay: async () => display,
    async close() {},
    onGpuClientOpen: (listener) => {
      onGpuClientOpen = listener
      return () => {
        onGpuClientOpen = null
      }
    },
  }

  const worker: WorkerPort = {
    onmessage: null,
    onerror: null,
    postMessage() {},
    terminate() {},
  }

  const host = new CompositorHost({
    container: container as unknown as HTMLElement,
    overlayRoot: overlayRoot as unknown as HTMLElement,
    windowTree: tree,
    wayland,
    output: { width: 1280, height: 720, scale: 1 },
    webGpuCapable: true,
    createWorker: () => worker,
  })

  const deliver = (message: WorkerOutMessage) => {
    worker.onmessage?.({ data: message } as MessageEvent<WorkerOutMessage>)
  }

  const flush = async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }

  const dispose = () => {
    abort.abort()
    host.dispose()
    tree.dispose()
    channelA.port1.close()
    channelA.port2.close()
    channelB.port1.close()
    channelB.port2.close()
  }

  return {
    host,
    tree,
    events,
    updateCalls,
    presentCount: () => presents,
    deliver,
    openGpuClient: (client) => onGpuClientOpen?.(client),
    flush,
    dispose,
  }
}

async function expectNoopCommit(h: HostHarness, payload: SurfaceCommitPayload): Promise<void> {
  h.events.length = 0
  h.updateCalls.length = 0
  h.deliver({ type: WorkerOutType.SurfaceCommit, payload })
  await h.flush()
  expect(h.events).toEqual([])
  expect(h.updateCalls).toEqual([])
}

function deliverShmCommitRange(
  h: ReturnType<typeof createHostHarness>,
  width: number,
  height: number,
  fromSeq: number,
  toSeq: number,
): void {
  for (let seq = fromSeq; seq <= toSeq; seq++) {
    h.deliver({
      type: WorkerOutType.SurfaceCommit,
      payload: makeShmCommit(width, height, { commitSeq: seq }),
    })
  }
}

function deliverGpuCommitRange(
  h: ReturnType<typeof createHostHarness>,
  makeGpuCommit: (width: number, height: number, ticket: number) => SurfaceCommitPayload,
  width: number,
  height: number,
  fromTicket: number,
  toTicket: number,
): void {
  for (let ticket = fromTicket; ticket <= toTicket; ticket++) {
    h.deliver({ type: WorkerOutType.SurfaceCommit, payload: makeGpuCommit(width, height, ticket) })
  }
}

describe('CompositorHost geometry and toplevel deduplication', () => {
  let prevDocument: unknown
  let restoreWindow: (() => void) | undefined

  beforeEach(() => {
    prevDocument = Reflect.get(globalThis, 'document')
    Reflect.set(globalThis, 'document', new FakeDocument())
    restoreWindow = stubGlobalWindow({
      innerWidth: 1280,
      innerHeight: 720,
      devicePixelRatio: 1,
      addEventListener: () => {},
      removeEventListener: () => {},
    })
  })

  afterEach(() => {
    if (prevDocument === undefined) Reflect.deleteProperty(globalThis, 'document')
    else Reflect.set(globalThis, 'document', prevDocument)
    restoreWindow?.()
  })

  test('does not emit redundant Change events on repeated same-size SHM commits or unchanged toplevel updates', async () => {
    const h = createHostHarness()
    try {
      const snap = makeSnapshot()
      h.deliver({ type: WorkerOutType.ToplevelRegistered, snapshot: snap })
      h.deliver({ type: WorkerOutType.SurfaceCommit, payload: makeShmCommit(320, 240) })
      await h.flush()

      const entry = h.tree.getEntry('wl-1-20')
      expect(entry?.preferredWidth).toBe(320)
      expect(entry?.preferredHeight).toBe(240)

      h.events.length = 0
      h.updateCalls.length = 0

      // 20 consecutive frames at 320x240 must emit 0 Change events and 0 updateWindow calls.
      deliverShmCommitRange(h, 320, 240, 2, 21)
      await h.flush()
      expect(h.presentCount()).toBe(21)
      expect(h.events).toEqual([])
      expect(h.updateCalls).toEqual([])

      // Resizing to 480x360 emits exactly one Change event; repeated 480x360 commits emit none.
      h.deliver({
        type: WorkerOutType.SurfaceCommit,
        payload: makeShmCommit(480, 360, { commitSeq: 22 }),
      })
      await h.flush()
      expect(h.events.filter((e) => e.kind === WmEventKind.Change)).toHaveLength(1)
      expect(h.tree.getEntry('wl-1-20')).toMatchObject({
        preferredWidth: 480,
        preferredHeight: 360,
      })

      await expectNoopCommit(h, makeShmCommit(480, 360, { commitSeq: 23 }))

      // Unchanged ToplevelUpdated snapshot must emit 0 Change events and 0 updateWindow calls.
      h.deliver({ type: WorkerOutType.ToplevelUpdated, snapshot: makeSnapshot() })
      expect(h.events).toEqual([])
      expect(h.updateCalls).toEqual([])

      // Changed ToplevelUpdated title emits 1 Change event; repeating it emits 0.
      const renamed = makeSnapshot({ title: 'demo-renamed' })
      h.deliver({ type: WorkerOutType.ToplevelUpdated, snapshot: renamed })
      expect(h.events.filter((e) => e.kind === WmEventKind.Change)).toHaveLength(1)
      expect(h.tree.getEntry('wl-1-20')?.title).toBe('demo-renamed')

      h.events.length = 0
      h.updateCalls.length = 0
      h.deliver({ type: WorkerOutType.ToplevelUpdated, snapshot: renamed })
      expect(h.events).toEqual([])
      expect(h.updateCalls).toEqual([])

      // External WM state change followed by client snapshot restores client state in tree.
      h.tree.updateWindow('wl-1-20', { requestedState: { maximized: true } })
      h.events.length = 0
      h.deliver({ type: WorkerOutType.ToplevelUpdated, snapshot: renamed })
      expect(h.events.filter((e) => e.kind === WmEventKind.Change)).toHaveLength(1)
      expect(h.tree.getEntry('wl-1-20')?.requestedState.maximized).toBe(false)

      // Unmap then remap with same size still syncs initial geometry and stays quiet afterwards.
      h.deliver({
        type: WorkerOutType.SurfaceCommit,
        payload: makeShmCommit(0, 0, { commitSeq: 24, unmapped: true, pixels: null }),
      })
      await h.flush()
      expect(h.tree.getEntry('wl-1-20')).toBeUndefined()

      h.deliver({
        type: WorkerOutType.SurfaceCommit,
        payload: makeShmCommit(480, 360, { commitSeq: 25 }),
      })
      await h.flush()
      expect(h.tree.getEntry('wl-1-20')).toMatchObject({
        preferredWidth: 480,
        preferredHeight: 360,
      })

      await expectNoopCommit(h, makeShmCommit(480, 360, { commitSeq: 26 }))
    } finally {
      h.dispose()
    }
  })

  test('does not emit redundant Change events on repeated same-size WebGPU commits', async () => {
    const h = createHostHarness()
    const clientAbort = new AbortController()
    try {
      let gpuCommits = 0
      const binding: DisplayHostGpuBinding = {
        id: 1,
        resizeGeneration: 1,
        async commit() {
          gpuCommits++
        },
        async abandon() {},
        async dispose() {},
      }
      h.openGpuClient({
        pid: 42,
        generation: 1,
        signal: clientAbort.signal,
        async bind() {
          return binding
        },
      })
      h.deliver({ type: WorkerOutType.ToplevelRegistered, snapshot: makeSnapshot() })
      h.deliver({
        type: WorkerOutType.GpuBind,
        peer: { pid: 42, generation: 1 },
        connectionGen: 1,
        bindingKey: 7,
        resizeGeneration: 1,
        surfaceId: 10,
        surfaceIncarnation: 1,
      })
      await h.flush()

      const makeGpuCommit = (
        width: number,
        height: number,
        ticket: number,
      ): SurfaceCommitPayload => ({
        ...makeShmCommit(width, height, {
          commitSeq: ticket,
          pixels: null,
          gpu: {
            bindingKey: 7,
            resizeGeneration: 1,
            ticket,
            width,
            height,
            bufferId: 100 + ticket,
          },
        }),
      })

      h.deliver({ type: WorkerOutType.SurfaceCommit, payload: makeGpuCommit(640, 480, 1) })
      await h.flush()
      expect(h.tree.getEntry('wl-1-20')).toMatchObject({
        preferredWidth: 640,
        preferredHeight: 480,
      })

      h.events.length = 0
      h.updateCalls.length = 0
      deliverGpuCommitRange(h, makeGpuCommit, 640, 480, 2, 15)
      await h.flush()
      expect(gpuCommits).toBe(15)
      expect(h.events).toEqual([])
      expect(h.updateCalls).toEqual([])

      h.deliver({ type: WorkerOutType.SurfaceCommit, payload: makeGpuCommit(800, 600, 16) })
      await h.flush()
      expect(h.events.filter((e) => e.kind === WmEventKind.Change)).toHaveLength(1)
      expect(h.tree.getEntry('wl-1-20')).toMatchObject({
        preferredWidth: 800,
        preferredHeight: 600,
      })
    } finally {
      clientAbort.abort()
      h.dispose()
    }
  })
})
