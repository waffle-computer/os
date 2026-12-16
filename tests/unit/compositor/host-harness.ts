import {
  CompositorHost,
  type CompositorWmPort,
  type WorkerPort,
} from '../../../src/compositor/host'
import type { ToplevelRegistration, ToplevelStateSnapshot } from '../../../src/compositor/ports'
import {
  PixelFormatName,
  WorkerOutType,
  type SurfaceCommitPayload,
  type WorkerInMessage,
  type WorkerOutMessage,
} from '../../../src/compositor/worker-protocol'
import type {
  DisplayHost,
  DisplayHostGpuClient,
  DisplayHostSurface,
  WaylandRuntimePort,
} from '../../../src/session/wayland'
import {
  DEFAULT_WINDOW_STATE,
  WmEngine,
  type WmCommand,
  type WmCommandKindValue,
} from '../../../src/wm'
import { FakeDocument, stubGlobalWindow } from '../wm/fake-dom'
import { ManualClock } from '../wm/harness'

/** Installs the global `document` and `window` the host reads. Returns the restore. */
export function installHostGlobals(): () => void {
  const prevDocument = Reflect.get(globalThis, 'document')
  Reflect.set(globalThis, 'document', new FakeDocument())
  const restoreWindow = stubGlobalWindow({
    innerWidth: 1280,
    innerHeight: 720,
    devicePixelRatio: 1,
    addEventListener: () => {},
    removeEventListener: () => {},
  })
  return () => {
    if (prevDocument === undefined) Reflect.deleteProperty(globalThis, 'document')
    else Reflect.set(globalThis, 'document', prevDocument)
    restoreWindow()
  }
}

export const WINDOW_ID = 'wl-1-20'

export interface HostHarness {
  /** The container's document, which the host's Pointer Lock controller listens on. */
  readonly doc: FakeDocument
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

export function makeSnapshot(patch: Partial<ToplevelStateSnapshot> = {}): ToplevelStateSnapshot {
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

export function makeRegistration(patch: Partial<ToplevelRegistration> = {}): ToplevelRegistration {
  return { ...makeSnapshot(), requested: DEFAULT_WINDOW_STATE, stateReply: false, ...patch }
}

export function makeShmCommit(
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

export function createHostHarness(): HostHarness {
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
    doc,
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

/** Registers toplevel 20 and maps it with a 320x240 SHM buffer. */
export async function mapToplevel(h: HostHarness): Promise<void> {
  h.deliver({ type: WorkerOutType.ToplevelRegistered, registration: makeRegistration() })
  h.deliver({ type: WorkerOutType.SurfaceCommit, payload: makeShmCommit(320, 240) })
  await h.flush()
}
