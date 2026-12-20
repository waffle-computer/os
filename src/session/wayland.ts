import { SystemLoad, type ObserveLoad } from './load'
import type {
  DisplayGpuClient,
  GraphicsSession,
  DisplayPackedRect,
  DisplayPixelFormat,
  DisplayRect,
  DisplayRevisionCommit,
  DisplayShmFrame,
  DisplaySinkRebindResult,
  DisplaySurface,
  Runtime,
  RuntimeDisplay,
  RuntimeLocalListener,
  RuntimeNetwork,
} from '@waffle-os/runtime'
import { DIRECTORY } from './storage'

function closePortQuietly(port: MessagePort): void {
  try {
    port.close()
  } catch {
    // Port may already be transferred to the compositor worker.
  }
}

export const WAYLAND_RUNTIME_DIR = '/run/user/1000'
export const WAYLAND_SOCKET_NAME = 'wayland-0'
export const WAYLAND_KEYMAP_NAME = 'xkb-keymap'
const RUNTIME_DIR_MODE = 0o700
const COMPOSITOR_CREDENTIALS = Object.freeze({ pid: 1, uid: 1000, gid: 1000 })

export const DisplayFormat = {
  Xrgb8888: 'xrgb8888',
  Argb8888: 'argb8888',
} as const

export type DisplayFormatValue = (typeof DisplayFormat)[keyof typeof DisplayFormat]

export interface DisplayHostRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface DisplayHostPackedRect extends DisplayHostRect {
  readonly byteOffset: number
  readonly stride: number
}

export interface DisplayHostShmFrame {
  readonly width: number
  readonly height: number
  readonly format: DisplayFormatValue
  readonly pixels: ArrayBuffer
  readonly stride?: number
  readonly damage?: readonly DisplayHostRect[]
  readonly packedRects?: readonly DisplayHostPackedRect[]
}

export interface DisplayHostSinkRebindResult {
  readonly republished: boolean
  readonly retainedLost: boolean
}

export interface DisplayHostSurface {
  readonly id: number
  presentShm(frame: DisplayHostShmFrame): Promise<void>
  rebindSink(canvas: HTMLCanvasElement): Promise<DisplayHostSinkRebindResult>
  unmap(): void
  dispose(): void
}

export interface DisplayHostGroupUpdate {
  readonly surface: DisplayHostSurface
  readonly frame: DisplayHostShmFrame
}

export interface DisplayHostRevisionCommit {
  readonly group: number
  readonly revision: number
  readonly latchedRevision: number
  readonly applied: boolean
}

type Software = Awaited<ReturnType<RuntimeDisplay['createShmOutput']>>
export type SoftwareImage = Software['root']
export type SoftwareBatch = Awaited<ReturnType<Software['stage']>>
export type SoftwareTarget = Parameters<Software['present']>[0]
export interface SoftwareChange {
  readonly image: SoftwareImage
  readonly sequence: number
  readonly frame: DisplayHostShmFrame
}
export interface SoftwareOutput extends Omit<Software, 'stage'> {
  stage(updates: readonly SoftwareChange[]): Promise<SoftwareBatch>
}

export function stationarySession(): boolean {
  return (
    (globalThis as typeof globalThis & { __stationaryEnabled?: boolean }).__stationaryEnabled ===
    true
  )
}

export interface DisplayHost {
  createSoftwareOutput?(imageId: number, width: number, height: number): Promise<SoftwareOutput>
  createSurface(
    canvas: HTMLCanvasElement,
    options?: { readonly imageId?: number },
  ): DisplayHostSurface
  stageRevision(
    group: number,
    revision: number,
    updates: readonly DisplayHostGroupUpdate[],
  ): Promise<DisplayHostRevisionCommit>
}

export interface DisplayHostGpuBinding {
  readonly id: number
  readonly resizeGeneration: number
  commit(ticket: number): Promise<void>
  abandon(ticket: number): Promise<void>
  dispose(): Promise<void>
}

export interface DisplayHostGpuClient {
  readonly signal: AbortSignal
  readonly pid: number
  readonly generation: number
  bind(surface: DisplayHostSurface, resizeGeneration: number): Promise<DisplayHostGpuBinding>
}

type GpuListener = (client: DisplayHostGpuClient) => void

interface WaylandOwner extends WaylandRuntimePort {
  graphics(): Promise<GraphicsSession | undefined>
}

export interface WaylandRuntimePort {
  onGpuClientOpen(listener: GpuListener): () => void
  readonly listenerPort: MessagePort
  readonly readRectsPort: MessagePort
  /** Puts a keymap where clients can read it, and returns the name that the listener knows. */
  createKeymap(bytes: Uint8Array): Promise<string>
  openDisplay(): Promise<DisplayHost>
  close(): Promise<void>
}

function toRuntimeFrame(frame: DisplayHostShmFrame): DisplayShmFrame {
  return {
    width: frame.width,
    height: frame.height,
    format: frame.format as DisplayPixelFormat,
    pixels: frame.pixels,
    stride: frame.stride,
    damage: frame.damage as readonly DisplayRect[] | undefined,
    packedRects: frame.packedRects as readonly DisplayPackedRect[] | undefined,
  }
}

function wrapDisplay(
  display: RuntimeDisplay,
  rawByWrapped: WeakMap<DisplayHostSurface, DisplaySurface>,
): DisplayHost {
  return {
    async createSoftwareOutput(imageId, width, height) {
      const output = await display.createShmOutput(imageId, width, height)
      return {
        root: output.root,
        retired: output.retired,
        createImage: output.createImage,
        retire: output.retire,
        present: output.present,
        attach: output.attach,
        retain: output.retain,
        dispose: output.dispose,
        stage: (updates) =>
          output.stage(
            updates.map(({ image, sequence, frame }) => ({
              image,
              sequence,
              frame: toRuntimeFrame(frame),
            })),
          ),
      }
    },
    createSurface(canvas, options) {
      const surface = display.createSurface(canvas, options)
      const wrapped: DisplayHostSurface = {
        id: surface.id,
        presentShm: (frame) => surface.presentShm(toRuntimeFrame(frame)),
        rebindSink: (canvas): Promise<DisplaySinkRebindResult> => surface.rebindSink(canvas),
        unmap: () => surface.unmap(),
        dispose: () => surface.dispose(),
      }
      rawByWrapped.set(wrapped, surface)
      return wrapped
    },
    stageRevision(group, revision, updates): Promise<DisplayRevisionCommit> {
      const mapped = updates.map((entry) => {
        const raw = rawByWrapped.get(entry.surface)
        if (!raw) throw new Error(`Unknown display surface ${entry.surface.id}`)
        return { surface: raw, frame: toRuntimeFrame(entry.frame) }
      })
      return display.stageRevision(group, revision, mapped)
    },
  }
}

const WAYLAND_DIR_CHAIN = ['/run', '/run/user', WAYLAND_RUNTIME_DIR] as const

async function ensureRuntimeDirectory(runtime: Runtime): Promise<void> {
  for (const dir of WAYLAND_DIR_CHAIN) {
    const existing = await runtime.filesystem.stat(dir, { follow: false })
    if (existing && existing.kind !== DIRECTORY) {
      throw new Error(`${dir} is not a directory`)
    }
    if (!existing) {
      await runtime.filesystem.mkdirp(dir)
    }
  }
  await runtime.filesystem.chmod(WAYLAND_RUNTIME_DIR, RUNTIME_DIR_MODE)
}

export interface WaylandRuntimePrefetch {
  readonly network?: Promise<RuntimeNetwork>
}

function openNetwork(
  runtime: Runtime,
  signal: AbortSignal,
  observeLoad?: ObserveLoad,
  prefetched?: Promise<RuntimeNetwork>,
): Promise<RuntimeNetwork> {
  if (prefetched) return prefetched
  if (observeLoad) return observeLoad(SystemLoad.Network, () => runtime.network(), signal)
  return runtime.network()
}

export async function openWaylandRuntime(
  runtime: Runtime,
  signal: AbortSignal,
  observeLoad?: ObserveLoad,
  prefetched?: WaylandRuntimePrefetch,
): Promise<WaylandOwner> {
  signal.throwIfAborted()
  await ensureRuntimeDirectory(runtime)
  signal.throwIfAborted()

  const lease = await runtime.filesystem.directoryHandle(WAYLAND_RUNTIME_DIR)
  let listener: RuntimeLocalListener | undefined
  let readRectsPort: MessagePort | undefined

  try {
    signal.throwIfAborted()
    const network = await openNetwork(runtime, signal, observeLoad, prefetched?.network)
    signal.throwIfAborted()
    const bind = () =>
      network.listenLocal({
        directory: lease.handle,
        name: WAYLAND_SOCKET_NAME,
        credentials: COMPOSITOR_CREDENTIALS,
      })
    listener = observeLoad ? await observeLoad(SystemLoad.Listener, bind, signal) : await bind()
    signal.throwIfAborted()
    readRectsPort = await runtime.filesystem.createReadRectsPort()
    signal.throwIfAborted()
  } catch (error) {
    readRectsPort?.close()
    await listener?.close().catch(() => {})
    lease.release()
    throw error
  }

  let closed = false
  let closing: Promise<void> | undefined
  let raw: Promise<RuntimeDisplay> | undefined
  let displayPromise: Promise<DisplayHost> | undefined
  let policy: GraphicsSession | undefined
  const surfaces = new WeakMap<DisplayHostSurface, DisplaySurface>()
  const listeners = new Set<GpuListener>()
  const display = () => (raw ??= runtime.display())
  const opened = (client: DisplayGpuClient) => {
    if (closed) return
    const wrapped: DisplayHostGpuClient = {
      signal: client.signal,
      pid: client.pid,
      generation: client.generation,
      async bind(surface, generation) {
        const original = surfaces.get(surface)
        if (closed || !original) throw new Error('Display surface unavailable')
        return client.bind(original, generation)
      },
    }
    for (const listener of listeners) listener(wrapped)
  }

  const activeListener = listener
  const activeReadRectsPort = readRectsPort

  return {
    listenerPort: activeListener.port,
    readRectsPort: activeReadRectsPort,
    async createKeymap(bytes) {
      if (closed) throw new Error('Wayland runtime is closed')
      return activeListener.createMemfd(bytes, { name: WAYLAND_KEYMAP_NAME })
    },
    onGpuClientOpen(listener) {
      if (!closed) listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async graphics() {
      if (stationarySession() || closed) return
      const owner = await display()
      if (closed || signal.aborted) return
      return (policy ??= owner.createGraphicsSession(opened))
    },
    openDisplay() {
      if (closed) return Promise.reject(new Error('Wayland runtime is closed'))
      displayPromise ??= display().then((owner) => wrapDisplay(owner, surfaces))
      return displayPromise
    },
    close() {
      if (closing) return closing
      closed = true
      listeners.clear()
      policy?.revoke()
      closing = Promise.resolve()
        .then(async () => {
          closePortQuietly(activeReadRectsPort)
          await activeListener.close().catch(() => {})
        })
        .finally(() => {
          lease.release()
        })
      return closing
    },
  }
}
