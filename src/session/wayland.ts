import type {
  DisplayGpuClient,
  GraphicsSession,
  DisplayPackedRect,
  DisplayPixelFormat,
  DisplayRect,
  DisplayRevisionCommit,
  DisplayShmFrame,
  DisplaySurface,
  Runtime,
  RuntimeDisplay,
  RuntimeLocalListener,
} from '@waffle-os/runtime'
import { DIRECTORY } from './storage'
import { buildUsXkbKeymapBytes } from './xkb-keymap'

export const WAYLAND_RUNTIME_DIR = '/run/user/1000'
export const WAYLAND_SOCKET_NAME = 'wayland-0'
export const WAYLAND_KEYMAP_NAME = 'keymap.xkb'
const RUNTIME_DIR_MODE = 0o700
const KEYMAP_FILE_MODE = 0o444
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

export interface DisplayHostSurface {
  readonly id: number
  presentShm(frame: DisplayHostShmFrame): Promise<void>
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

export interface DisplayHost {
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
  readonly keymapHandle: string | null
  readonly keymapSize: number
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
    createSurface(canvas, options) {
      const surface = display.createSurface(canvas, options)
      const wrapped: DisplayHostSurface = {
        id: surface.id,
        presentShm: (frame) => surface.presentShm(toRuntimeFrame(frame)),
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

export async function openWaylandRuntime(
  runtime: Runtime,
  signal: AbortSignal,
): Promise<WaylandOwner> {
  signal.throwIfAborted()
  await ensureRuntimeDirectory(runtime)
  signal.throwIfAborted()

  const lease = await runtime.filesystem.directoryHandle(WAYLAND_RUNTIME_DIR)
  let listener: RuntimeLocalListener | undefined
  let readRectsPort: MessagePort | undefined
  let keymapHandle: string | null = null
  let keymapSize = 0

  try {
    signal.throwIfAborted()
    const keymapBytes = buildUsXkbKeymapBytes()
    await runtime.filesystem.writeFile(
      `${WAYLAND_RUNTIME_DIR}/${WAYLAND_KEYMAP_NAME}`,
      keymapBytes,
      {
        mode: KEYMAP_FILE_MODE,
      },
    )
    signal.throwIfAborted()
    const network = await runtime.network()
    signal.throwIfAborted()
    listener = await network.listenLocal({
      directory: lease.handle,
      name: WAYLAND_SOCKET_NAME,
      credentials: COMPOSITOR_CREDENTIALS,
    })
    signal.throwIfAborted()
    keymapHandle = await listener.openFile(lease.handle, WAYLAND_KEYMAP_NAME)
    keymapSize = keymapBytes.byteLength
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
    keymapHandle,
    keymapSize,
    onGpuClientOpen(listener) {
      if (!closed) listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async graphics() {
      if (closed) return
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
          try {
            activeReadRectsPort.close()
          } catch {
            // Port may already be transferred to the compositor worker.
          }
          await activeListener.close().catch(() => {})
        })
        .finally(() => {
          lease.release()
        })
      return closing
    },
  }
}
