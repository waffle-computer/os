import { afterEach, beforeEach } from 'bun:test'
import {
  CompositorHost,
  preloadCompositorRuntime,
  type CompositorHostOptions,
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
import type { DisplayHostGpuClient, WaylandRuntimePort } from '../../../src/session/wayland'
import {
  DEFAULT_VIEWPORT,
  DEFAULT_WINDOW_STATE,
  NO_CONFIGURE,
  WmEngine,
  type KeyboardClient,
  type WmCommand,
  type WmCommandKindValue,
} from '../../../src/wm'
import { FakeDocument, stubGlobalWindow, type FakeElement } from '../wm/fake-dom'
import { ManualClock } from '../wm/harness'
import { Desktop, DESKTOP_VIEWPORT } from './desktop'
import { FakeDisplay } from './fake-display'
import { WorkerTurns } from './worker-turns'

/** The window manager's name for the first window that opens. */
export const WINDOW_ID = 'wl-1'

await preloadCompositorRuntime()
/** The constants of the browser's `WheelEvent`. */
const WHEEL_DELTA_MODES = { DOM_DELTA_PIXEL: 0, DOM_DELTA_LINE: 1, DOM_DELTA_PAGE: 2 } as const

export interface HostHarness {
  readonly host: CompositorHost
  /** Where the host puts its popups. */
  readonly overlay: HTMLElement
  readonly engine: WmEngine
  /** Every command batch the host ran, by command kind. */
  readonly runs: WmCommandKindValue[][]
  readonly mounts: Map<string, HTMLElement>
  readonly posted: WorkerInMessage[]
  readonly display: FakeDisplay
  /** What draws the windows, if the test asked for that. */
  readonly desktop: Desktop | null
  /** What the host reported as an error, in order. */
  readonly errors: string[]
  /** Hands the host a message in its turn, as the worker does. */
  readonly deliver: (message: WorkerOutMessage) => void
  /** Hands it one at once. A real worker keeps the turns itself. */
  readonly receive: (message: WorkerOutMessage) => void
  readonly openGpuClient: (client: DisplayHostGpuClient) => void
  readonly flush: () => Promise<void>
  /** Where the window manager puts the windows that open. */
  windowsAt: PagePoint
  /** How far from its place each window is drawn, as while it opens. */
  windowDrift: PagePoint
  readonly dispose: () => void
}

export interface PagePoint {
  readonly x: number
  readonly y: number
}

export function makeSnapshot(patch: Partial<ToplevelStateSnapshot> = {}): ToplevelStateSnapshot {
  return {
    connectionGen: 1,
    surfaceId: 10,
    surfaceIncarnation: 1,
    toplevelId: 20,
    toplevelIncarnation: 1,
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
    frameMissing: false,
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
    answers: NO_CONFIGURE,
    popupGeometry: null,
    hasFrameCallbacks: false,
    ...patch,
  }
}

let lastCommitId = 0

/** The host gives the id back when it is done with the commit. */
export function nextCommitId(): number {
  return ++lastCommitId
}

/** A commit as the worker sends it. */
export function commitOf(payload: SurfaceCommitPayload): WorkerOutMessage {
  return { type: WorkerOutType.SurfaceCommit, commitId: nextCommitId(), payload }
}

export interface HostHarnessOptions extends Pick<
  CompositorHostOptions,
  'onTextFieldKnown' | 'platform' | 'inputEnabled' | 'onClipboardPending' | 'onClipboardStatus'
> {
  /** Hears which commits the host is done with, for a worker that keeps the turns. */
  readonly onCommitDone?: (commitId: number) => void
  /** Hears that the host has another message for the worker. */
  readonly onPosted?: (message: WorkerInMessage) => void
  readonly wm?: Partial<CompositorWmPort>
  readonly onFocusChanged?: (id: string | null) => void
  /** Leaves the windows to the real window manager. Without it, they all open at `windowsAt`. */
  readonly hasDesktop?: boolean
}

/** As the desktop hands the keys of its page to the apps. */
function keyboardOf(host: CompositorHost): KeyboardClient {
  return {
    acceptsInput: (target) => host.acceptsInput(target),
    ownsImeField: (windowId, target) => host.ownsImeField(windowId, target),
    keyDown: (event) => host.handleKeyDown(event),
    keyUp: (event) => host.handleKeyUp(event),
    blur: () => host.handleBlur(),
  }
}

export function createHostHarness(
  overrides: Partial<Pick<WaylandRuntimePort, 'createKeymap' | 'openDisplay'>> = {},
  options: HostHarnessOptions = {},
): HostHarness {
  // The page's own document, which the host makes its windows in.
  const page: unknown = Reflect.get(globalThis, 'document')
  const doc = page instanceof FakeDocument ? page : new FakeDocument()
  const container = doc.createElement('div')
  const overlayRoot = doc.createElement('div')
  const stage = doc.createElement('div')
  doc.body.append(stage, overlayRoot)
  const runs: WmCommandKindValue[][] = []
  const mounts = new Map<string, HTMLElement>()
  const posted: WorkerInMessage[] = []
  const hostRef: { current: CompositorHost | null } = { current: null }
  const clock = new ManualClock()
  const engine = new WmEngine(
    {
      configure: (configure) => hostRef.current?.handleWindowConfigure(configure),
      // Every window that opens gets the focus, and the window manager draws it right then.
      focusChanged: (id) => {
        drawWindows()
        options.onFocusChanged?.(id)
      },
      focusRefreshed: () => desktop?.draw(),
      closeRequested: (id) => {
        hostRef.current?.handleWindowCloseRequested(id)
      },
      layerDismissed: (layer) => hostRef.current?.handleLayerDismissed(layer),
      arranged: () => {},
    },
    { clock, viewport: options.hasDesktop ? DESKTOP_VIEWPORT : DEFAULT_VIEWPORT },
  )
  const desktop = options.hasDesktop
    ? new Desktop(engine, clock, stage, {
        client: () => hostRef.current && keyboardOf(hostRef.current),
        layoutApplied: () => hostRef.current?.handleLayoutReported(),
        windowHeld: (id) => hostRef.current?.handleWindowHeld(id),
      })
    : null
  const wm: CompositorWmPort = {
    run: (commands: readonly WmCommand[]) => {
      runs.push(commands.map((command) => command.kind))
      engine.run(commands)
    },
    registerMount: (id, element) => {
      desktop?.registerMount(id, element)
      mounts.set(id, element)
    },
    unregisterMount: (id, element) => {
      desktop?.unregisterMount(id, element)
      if (mounts.get(id) === element) mounts.delete(id)
    },
    registerLayerElement: () => {},
    adopt: (id, edge) => desktop?.adopt(id, edge) ?? false,
    placeOf: (id) => {
      if (desktop) return desktop.placeOf(id)
      const element = mounts.get(id)
      if (!element?.isConnected) return null
      const { left: x, top: y } = element.getBoundingClientRect()
      const { windowDrift } = harness
      return { now: { x, y }, atRest: { x: x - windowDrift.x, y: y - windowDrift.y } }
    },
    ...options.wm,
  }

  let onGpuClientOpen: ((client: DisplayHostGpuClient) => void) | null = null
  const display = new FakeDisplay()
  const errors: string[] = []

  const channelA = new MessageChannel()
  const channelB = new MessageChannel()
  const wayland: WaylandRuntimePort = {
    listenerPort: channelA.port1,
    readRectsPort: channelB.port1,
    createKeymap: async () => 'keymap',
    openDisplay: async () => display,
    async close() {},
    onGpuClientOpen: (listener) => {
      onGpuClientOpen = listener
      return () => {
        onGpuClientOpen = null
      }
    },
    ...overrides,
  }

  const worker: WorkerPort = {
    onmessage: null,
    onerror: null,
    postMessage(message: WorkerInMessage) {
      if (message.type !== WorkerInType.CommitDone) {
        posted.push(message)
        options.onPosted?.(message)
        return
      }
      turns.done(message.commitId)
      options.onCommitDone?.(message.commitId)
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
    onError: (message) => errors.push(message),
    createWorker: () => worker,
    onTextFieldKnown: options.onTextFieldKnown,
    platform: options.platform,
    inputEnabled: options.inputEnabled,
    onClipboardPending: options.onClipboardPending,
    onClipboardStatus: options.onClipboardStatus,
  })
  hostRef.current = host

  const receive = (message: WorkerOutMessage) => {
    worker.onmessage?.({ data: message } as MessageEvent<WorkerOutMessage>)
  }
  const turns = new WorkerTurns(receive)

  const flush = async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }

  const drawWindows = () => {
    if (desktop) {
      desktop.draw()
      return
    }
    const { x, y } = harness.windowsAt
    const windows = Array.from(mounts.values()) as unknown as FakeElement[]
    for (const element of windows.filter((window) => !window.isConnected)) {
      element.getBoundingClientRect = () => {
        const { windowDrift } = harness
        return { left: x + windowDrift.x, top: y + windowDrift.y, width: 0, height: 0 }
      }
      const frame = doc.createElement('div')
      frame.append(element)
      stage.append(frame)
    }
    host.handleLayoutReported()
  }

  const dispose = () => {
    host.dispose()
    desktop?.dispose()
    stage.remove()
    overlayRoot.remove()
    channelA.port1.close()
    channelA.port2.close()
    channelB.port1.close()
    channelB.port2.close()
  }

  const harness: HostHarness = {
    host,
    overlay: overlayRoot as unknown as HTMLElement,
    engine,
    runs,
    mounts,
    posted,
    display,
    desktop,
    errors,
    deliver: (message) => turns.deliver(message),
    receive,
    openGpuClient: (client) => onGpuClientOpen?.(client),
    flush,
    windowsAt: { x: 0, y: 0 },
    windowDrift: { x: 0, y: 0 },
    dispose,
  }
  return harness
}

/** Registers toplevel 20 and maps it with a 320x240 SHM buffer. */
export async function mapToplevel(h: HostHarness): Promise<void> {
  h.deliver({ type: WorkerOutType.ToplevelRegistered, registration: makeRegistration() })
  h.deliver(commitOf(makeShmCommit(320, 240)))
  await h.flush()
}

/**
 * Gives each test of the enclosing `describe` the page globals the host reads. The returned
 * clock runs the host's animation frames.
 */
export function installHostGlobals(): ManualClock {
  const frames = new ManualClock()
  let prevDocument: unknown
  let prevWheelEvent: unknown
  let restoreWindow: (() => void) | undefined

  beforeEach(() => {
    globalThis.requestAnimationFrame = (callback) =>
      frames.requestFrame(() => callback(performance.now()))
    globalThis.cancelAnimationFrame = (handle) => frames.cancelFrame(handle)
    prevDocument = Reflect.get(globalThis, 'document')
    Reflect.set(globalThis, 'document', new FakeDocument())
    prevWheelEvent = Reflect.get(globalThis, 'WheelEvent')
    Reflect.set(globalThis, 'WheelEvent', WHEEL_DELTA_MODES)
    restoreWindow = stubGlobalWindow({
      innerWidth: 1280,
      innerHeight: 720,
      devicePixelRatio: 1,
      addEventListener: () => {},
      removeEventListener: () => {},
    })
  })

  afterEach(() => {
    Reflect.deleteProperty(globalThis, 'requestAnimationFrame')
    Reflect.deleteProperty(globalThis, 'cancelAnimationFrame')
    if (prevDocument === undefined) Reflect.deleteProperty(globalThis, 'document')
    else Reflect.set(globalThis, 'document', prevDocument)
    if (prevWheelEvent === undefined) Reflect.deleteProperty(globalThis, 'WheelEvent')
    else Reflect.set(globalThis, 'WheelEvent', prevWheelEvent)
    restoreWindow?.()
  })

  return frames
}
