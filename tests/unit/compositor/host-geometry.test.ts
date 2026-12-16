import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  CompositorHost,
  type CompositorWmPort,
  type WorkerPort,
} from '../../../src/compositor/host'
import type { ToplevelRegistration, ToplevelStateSnapshot } from '../../../src/compositor/ports'
import {
  PixelFormatName,
  WorkerInType,
  WorkerOutType,
  type SurfaceCommitPayload,
  type WorkerInMessage,
  type WorkerOutMessage,
} from '../../../src/compositor/worker-protocol'
import type {
  DisplayHost,
  DisplayHostGpuBinding,
  DisplayHostGpuClient,
  DisplayHostSurface,
  WaylandRuntimePort,
} from '../../../src/session/wayland'
import {
  DEFAULT_WINDOW_STATE,
  WindowStateFlag,
  WindowStateKey,
  WmCommandKind,
  WmEngine,
  type WindowStateKeyValue,
  type WmCommand,
  type WmCommandKindValue,
} from '../../../src/wm'
import { FakeDocument, stubGlobalWindow } from '../wm/fake-dom'
import { ManualClock } from '../wm/harness'

const WINDOW_ID = 'wl-1-20'

interface HostHarness {
  readonly host: CompositorHost
  readonly engine: WmEngine
  /** Every command batch the host ran, by command kind. */
  readonly runs: WmCommandKindValue[][]
  readonly mounts: Map<string, HTMLElement>
  readonly posted: WorkerInMessage[]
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
    ...patch,
  }
}

function makeRegistration(patch: Partial<ToplevelRegistration> = {}): ToplevelRegistration {
  return { ...makeSnapshot(), requested: DEFAULT_WINDOW_STATE, stateReply: false, ...patch }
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
  const runs: WmCommandKindValue[][] = []
  const mounts = new Map<string, HTMLElement>()
  const posted: WorkerInMessage[] = []
  const hostRef: { current: CompositorHost | null } = { current: null }
  const engine = new WmEngine(
    {
      configure: (id, size, states, force) =>
        hostRef.current?.handleWindowConfigure(id, size, states, force),
      focusChanged: () => {},
      focusRefreshed: () => {},
      closeRequested: () => {},
      layerDismissed: (layer) => hostRef.current?.handleLayerDismissed(layer),
    },
    { clock: new ManualClock() },
  )
  const wm: CompositorWmPort = {
    run: (commands: readonly WmCommand[]) => {
      runs.push(commands.map((command) => command.kind))
      engine.run(commands)
    },
    registerMount: (id, element) => mounts.set(id, element),
    unregisterMount: (id) => mounts.delete(id),
    registerLayerElement: () => {},
    adopt: () => false,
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
    postMessage(message: WorkerInMessage) {
      posted.push(message)
    },
    terminate() {},
  }

  const host = new CompositorHost({
    container: container as unknown as HTMLElement,
    overlayRoot: overlayRoot as unknown as HTMLElement,
    wm,
    wayland,
    output: { width: 1280, height: 720, scale: 1 },
    webGpuCapable: true,
    createWorker: () => worker,
  })
  hostRef.current = host

  const deliver = (message: WorkerOutMessage) => {
    worker.onmessage?.({ data: message } as MessageEvent<WorkerOutMessage>)
  }

  const flush = async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }

  const dispose = () => {
    host.dispose()
    channelA.port1.close()
    channelA.port2.close()
    channelB.port1.close()
    channelB.port2.close()
  }

  return {
    host,
    engine,
    runs,
    mounts,
    posted,
    presentCount: () => presents,
    deliver,
    openGpuClient: (client) => onGpuClientOpen?.(client),
    flush,
    dispose,
  }
}

async function expectNoopCommit(h: HostHarness, payload: SurfaceCommitPayload): Promise<void> {
  h.runs.length = 0
  h.deliver({ type: WorkerOutType.SurfaceCommit, payload })
  await h.flush()
  expect(h.runs).toEqual([])
}

/** Registers toplevel 20 and maps it with a 320x240 SHM buffer. */
async function mapToplevel(h: HostHarness): Promise<void> {
  h.deliver({ type: WorkerOutType.ToplevelRegistered, registration: makeRegistration() })
  h.deliver({ type: WorkerOutType.SurfaceCommit, payload: makeShmCommit(320, 240) })
  await h.flush()
}

function requestState(h: HostHarness, state: WindowStateKeyValue, value: boolean): void {
  h.deliver({
    type: WorkerOutType.ToplevelStateRequested,
    connectionGen: 1,
    toplevelId: 20,
    state,
    value,
  })
}

function configures(h: HostHarness) {
  return h.posted.filter((message) => message.type === WorkerInType.ConfigureToplevel)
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

  test('same-size SHM commits and unchanged toplevel updates run no WM commands', async () => {
    const h = createHostHarness()
    try {
      await mapToplevel(h)
      expect(h.runs).toEqual([[WmCommandKind.AddWindow]])
      expect(h.engine.get(WINDOW_ID)?.committed).toEqual({ width: 320, height: 240 })
      expect(h.mounts.has(WINDOW_ID)).toBe(true)
      h.runs.length = 0

      // 20 consecutive frames at 320x240 run no commands.
      deliverShmCommitRange(h, 320, 240, 2, 21)
      await h.flush()
      expect(h.presentCount()).toBe(21)
      expect(h.runs).toEqual([])

      // Resizing to 480x360 commits the size once; repeated 480x360 commits do nothing.
      h.deliver({
        type: WorkerOutType.SurfaceCommit,
        payload: makeShmCommit(480, 360, { commitSeq: 22 }),
      })
      await h.flush()
      expect(h.runs).toEqual([[WmCommandKind.CommitSize]])
      expect(h.engine.get(WINDOW_ID)?.committed).toEqual({ width: 480, height: 360 })
      await expectNoopCommit(h, makeShmCommit(480, 360, { commitSeq: 23 }))

      // An unchanged ToplevelUpdated runs nothing; a new title runs one UpdateWindow.
      h.deliver({ type: WorkerOutType.ToplevelUpdated, snapshot: makeSnapshot() })
      expect(h.runs).toEqual([])
      const renamed = makeSnapshot({ title: 'demo-renamed' })
      h.deliver({ type: WorkerOutType.ToplevelUpdated, snapshot: renamed })
      expect(h.runs).toEqual([[WmCommandKind.UpdateWindow]])
      expect(h.engine.get(WINDOW_ID)?.title).toBe('demo-renamed')
      h.runs.length = 0
      h.deliver({ type: WorkerOutType.ToplevelUpdated, snapshot: renamed })
      expect(h.runs).toEqual([])

      // Unmap then remap with the same size re-adds the window and stays quiet afterwards.
      h.deliver({
        type: WorkerOutType.SurfaceCommit,
        payload: makeShmCommit(0, 0, { commitSeq: 24, unmapped: true, pixels: null }),
      })
      await h.flush()
      expect(h.engine.get(WINDOW_ID)).toBeUndefined()
      expect(h.mounts.has(WINDOW_ID)).toBe(false)

      h.deliver({
        type: WorkerOutType.SurfaceCommit,
        payload: makeShmCommit(480, 360, { commitSeq: 25 }),
      })
      await h.flush()
      expect(h.engine.get(WINDOW_ID)?.committed).toEqual({ width: 480, height: 360 })
      await expectNoopCommit(h, makeShmCommit(480, 360, { commitSeq: 26 }))
    } finally {
      h.dispose()
    }
  })

  test('set_title after a user maximize keeps the window maximized', async () => {
    const h = createHostHarness()
    try {
      await mapToplevel(h)
      h.engine.run([
        { kind: WmCommandKind.ToggleState, id: WINDOW_ID, state: WindowStateKey.Maximized },
      ])
      h.posted.length = 0

      h.deliver({ type: WorkerOutType.ToplevelUpdated, snapshot: makeSnapshot({ title: 'new' }) })
      expect(h.engine.get(WINDOW_ID)?.requested.maximized).toBe(true)
      expect(h.engine.get(WINDOW_ID)?.title).toBe('new')
      expect(configures(h)).toEqual([])
    } finally {
      h.dispose()
    }
  })

  test('a minimize requested before mapping is held without a forced reply', async () => {
    const h = createHostHarness()
    try {
      h.deliver({ type: WorkerOutType.ToplevelRegistered, registration: makeRegistration() })
      requestState(h, WindowStateKey.Minimized, true)
      h.deliver({ type: WorkerOutType.SurfaceCommit, payload: makeShmCommit(320, 240) })
      await h.flush()
      expect(h.engine.get(WINDOW_ID)?.requested.minimized).toBe(true)
      expect(configures(h).map((message) => message.force)).toEqual([false])
    } finally {
      h.dispose()
    }
  })

  test('client state requests are answered with forced configures, before and after mapping', async () => {
    const h = createHostHarness()
    try {
      h.deliver({
        type: WorkerOutType.ToplevelRegistered,
        registration: makeRegistration({
          requested: { ...DEFAULT_WINDOW_STATE, fullscreen: true },
          stateReply: true,
        }),
      })
      // Requested after registration but before the first buffer: held until mapping.
      requestState(h, WindowStateKey.Fullscreen, false)
      requestState(h, WindowStateKey.Maximized, true)
      expect(h.runs).toEqual([])
      h.deliver({ type: WorkerOutType.SurfaceCommit, payload: makeShmCommit(320, 240) })
      await h.flush()
      expect(h.engine.get(WINDOW_ID)?.requested).toEqual({
        maximized: true,
        fullscreen: false,
        minimized: false,
      })
      expect(configures(h)).toEqual([
        {
          type: WorkerInType.ConfigureToplevel,
          connectionGen: 1,
          toplevelId: 20,
          width: 1280,
          height: 688,
          states: [WindowStateFlag.Activated, WindowStateFlag.Maximized],
          force: true,
        },
      ])

      // A redundant request after mapping still gets exactly one (forced) reply.
      h.posted.length = 0
      requestState(h, WindowStateKey.Maximized, true)
      expect(configures(h)).toHaveLength(1)
      expect(configures(h)[0]).toMatchObject({ width: 1280, height: 688, force: true })
    } finally {
      h.dispose()
    }
  })

  test('same-size WebGPU commits run no WM commands', async () => {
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
      h.deliver({ type: WorkerOutType.ToplevelRegistered, registration: makeRegistration() })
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
      expect(h.engine.get(WINDOW_ID)?.committed).toEqual({ width: 640, height: 480 })

      h.runs.length = 0
      deliverGpuCommitRange(h, makeGpuCommit, 640, 480, 2, 15)
      await h.flush()
      expect(gpuCommits).toBe(15)
      expect(h.runs).toEqual([])

      h.deliver({ type: WorkerOutType.SurfaceCommit, payload: makeGpuCommit(800, 600, 16) })
      await h.flush()
      expect(h.runs).toEqual([[WmCommandKind.CommitSize]])
      expect(h.engine.get(WINDOW_ID)?.committed).toEqual({ width: 800, height: 600 })
    } finally {
      clientAbort.abort()
      h.dispose()
    }
  })
})
