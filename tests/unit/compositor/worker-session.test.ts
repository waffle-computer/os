import { describe, expect, test } from 'bun:test'
import {
  CompositorWorkerSession,
  DEFAULT_OUTPUT_CONFIG,
  InterfaceName,
  WaffleWebgpuManagerV1Request,
  WaffleWebgpuSurfaceV1Event,
  WaffleWebgpuSurfaceV1Request,
  WaffleWebgpuSurfaceV1RevokeReason,
  XdgSurfaceRequest,
  WlBufferEvent,
  WlCallbackEvent,
  WlDisplayEvent,
  WlDisplayRequest,
  WlShmError,
  WlShmFormat,
  WlShmPoolRequest,
  WlShmRequest,
  WlSubcompositorRequest,
  WlSubsurfaceRequest,
  WlSurfaceRequest,
  WorkerInType,
  WorkerOutType,
  XdgSurfaceEvent,
  XdgToplevelEvent,
  XdgToplevelRequest,
  XdgToplevelState,
  type WorkerOutMessage,
} from '../../../src/compositor/index'
import { WindowStateKey, type ConfigureSerial } from '../../../src/wm'
import {
  bindWaylandGlobal,
  buildCoreGlobalsBatch,
  buildShmFrameBatch,
  buildToplevelSetupBatch,
  concatWaylandBytes,
  encodeWaylandReq,
} from '../../wayland-helpers'
import { toplevelTarget } from './worker-harness'

/** One frame of surface 10, a desynchronized subsurface, which is read without a configure. */
function buildSimpleShmCommit(size: number, format: number): Uint8Array {
  return buildCoreGlobalsBatch([
    encodeWaylandReq(3, InterfaceName.WlCompositor, 0, [10]),
    encodeWaylandReq(3, InterfaceName.WlCompositor, 0, [11]),
    bindWaylandGlobal(2, InterfaceName.WlSubcompositor, 1, 12),
    encodeWaylandReq(
      12,
      InterfaceName.WlSubcompositor,
      WlSubcompositorRequest.GetSubsurface,
      [13, 10, 11],
    ),
    encodeWaylandReq(13, InterfaceName.WlSubsurface, WlSubsurfaceRequest.SetDesync),
    encodeWaylandReq(4, InterfaceName.WlShm, WlShmRequest.CreatePool, [20, 0, size * size * 4]),
    encodeWaylandReq(20, InterfaceName.WlShmPool, WlShmPoolRequest.CreateBuffer, [
      21,
      0,
      size,
      size,
      size * 4,
      format,
    ]),
    encodeWaylandReq(10, InterfaceName.WlSurface, WlSurfaceRequest.Attach, [21, 0, 0]),
    encodeWaylandReq(10, InterfaceName.WlSurface, WlSurfaceRequest.Commit),
  ])
}

interface MockHandle {
  readonly id: string
  readonly readable: boolean
  readonly pipe: boolean
}

interface QueuedReceive {
  readonly data: Uint8Array
  readonly handles?: readonly MockHandle[]
  readonly truncated?: boolean
}

function createHarness(webGpuCapable = false) {
  const listenerChannel = new MessageChannel()
  const readRectsChannel = new MessageChannel()
  const emitted: WorkerOutMessage[] = []
  const sentChunks: { client: number; data: Uint8Array }[] = []
  const retainedFiles = new Map<number, string>()
  const closedFiles: number[] = []
  const releasedTransfers: string[] = []
  const readRectCalls: {
    handle: number
    width: number
    height: number
    rects: readonly { x: number; y: number; width: number; height: number }[]
  }[] = []
  const receiveQueues = new Map<number, QueuedReceive[]>()
  const pendingReceives = new Map<number, number>()
  let nextReadHandle = 100
  let failReadRects = false

  function flushReceive(client: number): void {
    const reqId = pendingReceives.get(client)
    const queue = receiveQueues.get(client)
    if (reqId === undefined || !queue || queue.length === 0) return
    pendingReceives.delete(client)
    const next = queue.shift()!
    listenerChannel.port1.postMessage({
      op: 'reply',
      id: reqId,
      errno: 0,
      data: next.data,
      handles: next.handles,
      truncated: next.truncated,
    })
  }

  listenerChannel.port1.onmessage = (event: MessageEvent<Record<string, unknown>>) => {
    const req = event.data
    const id = req.id as number
    switch (req.op) {
      case 'receive': {
        const client = req.client as number
        pendingReceives.set(client, id)
        flushReceive(client)
        return
      }
      case 'send': {
        const data = req.data as Uint8Array
        sentChunks.push({ client: req.client as number, data: data.slice() })
        listenerChannel.port1.postMessage({ op: 'reply', id, errno: 0, count: data.byteLength })
        return
      }
      case 'close':
        listenerChannel.port1.postMessage({ op: 'reply', id, errno: 0 })
        return
      case 'retainReadFileHandle': {
        const file = nextReadHandle++
        retainedFiles.set(file, req.handle as string)
        listenerChannel.port1.postMessage({ op: 'reply', id, errno: 0, file })
        return
      }
      case 'closeReadFileHandle':
        closedFiles.push(req.file as number)
        listenerChannel.port1.postMessage({ op: 'reply', id, errno: 0 })
        return
      case 'release':
        releasedTransfers.push(req.handle as string)
        listenerChannel.port1.postMessage({ op: 'reply', id, errno: 0 })
        return
    }
  }
  listenerChannel.port1.start()

  readRectsChannel.port1.onmessage = (event: MessageEvent<Record<string, unknown>>) => {
    const msg = event.data
    if (msg.type !== 'readRects') return
    const id = msg.id as number
    const req = msg.request as {
      handle: number
      width: number
      height: number
      bytesPerPixel: number
      rects: readonly { x: number; y: number; width: number; height: number }[]
    }
    readRectCalls.push({
      handle: req.handle,
      width: req.width,
      height: req.height,
      rects: req.rects,
    })
    if (failReadRects) {
      readRectsChannel.port1.postMessage({
        type: 'readRectsReply',
        id,
        ok: false,
        errno: 22,
        message: 'truncated memfd',
      })
      return
    }
    let total = 0
    for (const r of req.rects) total += r.width * r.height * req.bytesPerPixel
    const buf = new ArrayBuffer(total)
    new Uint8Array(buf).fill(0xab)
    readRectsChannel.port1.postMessage({ type: 'readRectsReply', id, ok: true, buffer: buf }, [buf])
  }
  readRectsChannel.port1.start()

  const session = new CompositorWorkerSession((msg) => {
    emitted.push(msg)
    if (!('commitId' in msg)) return
    const { commitId } = msg
    queueMicrotask(() => session.handleMessage({ type: WorkerInType.CommitDone, commitId }))
  })
  session.handleMessage({
    type: WorkerInType.Init,
    webGpuCapable,
    listenerPort: listenerChannel.port2,
    readRectsPort: readRectsChannel.port2,
    output: DEFAULT_OUTPUT_CONFIG,
  })

  function acceptClient(
    client: number,
    image?: { generation?: number; graphicsEligible?: boolean },
  ): void {
    receiveQueues.set(client, [])
    listenerChannel.port1.postMessage({
      op: 'accepted',
      client,
      ...image,
      credentials: { pid: 10 + client, uid: 1000, gid: 1000 },
    })
  }

  function pushClientData(
    client: number,
    data: Uint8Array,
    handles?: readonly MockHandle[],
    truncated?: boolean,
  ): void {
    const queue = receiveQueues.get(client) ?? []
    receiveQueues.set(client, queue)
    queue.push({ data, handles, truncated })
    flushReceive(client)
  }

  async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error('Timed out waiting for compositor condition')
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  }

  function decodeClientFrames(
    client: number,
  ): { objectId: number; opcode: number; view: DataView; payloadOffset: number; size: number }[] {
    const combined = concatWaylandBytes(
      sentChunks.filter((c) => c.client === client).map((c) => c.data),
    )
    const view = new DataView(combined.buffer, combined.byteOffset, combined.byteLength)
    const out: {
      objectId: number
      opcode: number
      view: DataView
      payloadOffset: number
      size: number
    }[] = []
    let off = 0
    while (off + 8 <= combined.byteLength) {
      const objectId = view.getUint32(off, true)
      const word = view.getUint32(off + 4, true)
      const opcode = word & 0xffff
      const size = word >>> 16
      if (size < 8 || off + size > combined.byteLength) break
      out.push({ objectId, opcode, view, payloadOffset: off + 8, size })
      off += size
    }
    return out
  }

  function decodeClientEvents(client: number): { objectId: number; opcode: number }[] {
    return decodeClientFrames(client).map(({ objectId, opcode }) => ({ objectId, opcode }))
  }

  function dispose(): void {
    session.dispose()
    listenerChannel.port1.close()
    readRectsChannel.port1.close()
  }

  return {
    session,
    emitted,
    sentChunks,
    retainedFiles,
    closedFiles,
    releasedTransfers,
    readRectCalls,
    acceptClient,
    pushClientData,
    waitFor,
    decodeClientEvents,
    decodeClientFrames,
    setFailReadRects: (v: boolean) => {
      failReadRects = v
    },
    dispose,
  }
}

describe('CompositorWorkerSession', () => {
  test('reads full then partial damage via readRects, releases buffer immediately, and cleans FDs on close', async () => {
    const h = createHarness()
    try {
      h.acceptClient(1)
      h.pushClientData(1, buildToplevelSetupBatch('demo'))

      await h.waitFor(() => h.emitted.some((m) => m.type === WorkerOutType.ToplevelRegistered))

      // Ack initial configure (serial 1), create SHM pool with FD handle, commit frame 1 (64x64)
      h.pushClientData(
        1,
        buildShmFrameBatch(
          1,
          64,
          [4, 4, 10, 10],
          [encodeWaylandReq(4, InterfaceName.WlShm, WlShmRequest.CreatePool, [20, 0, 64 * 64 * 4])],
        ),
        [{ id: 'memfd-1', readable: true, pipe: false }],
      )

      const pixelCommits = () =>
        h.emitted.filter(
          (m): m is Extract<WorkerOutMessage, { type: typeof WorkerOutType.SurfaceCommit }> =>
            m.type === WorkerOutType.SurfaceCommit && m.payload.pixels !== null,
        )
      await h.waitFor(() => pixelCommits().length >= 1)
      const first = pixelCommits()[0]!
      expect(first.payload.fullFrame).toBe(true)
      expect(first.payload.packedRects).toEqual([
        { x: 0, y: 0, width: 64, height: 64, byteOffset: 0, stride: 64 * 4 },
      ])
      expect(first.payload.pixels?.byteLength).toBe(64 * 64 * 4)

      // Buffer release must already be sent after pixel copy so single-buffered clients can reuse!
      await h.waitFor(() =>
        h
          .decodeClientEvents(1)
          .some((e) => e.objectId === 21 && e.opcode === WlBufferEvent.Release),
      )

      // Frame tick delivers wl_callback.done
      h.session.handleMessage({ type: WorkerInType.FrameTick, timestampMs: 1234 })
      await h.waitFor(() =>
        h.decodeClientEvents(1).some((e) => e.objectId === 30 && e.opcode === WlCallbackEvent.Done),
      )

      // Commit frame 2 with partial damage: must read ONLY damaged rect!
      h.pushClientData(
        1,
        concatWaylandBytes([
          encodeWaylandReq(10, InterfaceName.WlSurface, WlSurfaceRequest.Attach, [21, 0, 0]),
          encodeWaylandReq(
            10,
            InterfaceName.WlSurface,
            WlSurfaceRequest.DamageBuffer,
            [10, 12, 8, 6],
          ),
          encodeWaylandReq(10, InterfaceName.WlSurface, WlSurfaceRequest.Commit),
        ]),
      )
      await h.waitFor(() => pixelCommits().length >= 2)
      const second = pixelCommits()[1]!
      expect(second.payload.fullFrame).toBe(false)
      expect(second.payload.packedRects).toEqual([
        { x: 10, y: 12, width: 8, height: 6, byteOffset: 0, stride: 8 * 4 },
      ])
      expect(second.payload.pixels?.byteLength).toBe(8 * 6 * 4)

      // Close toplevel sends xdg_toplevel.close
      h.session.handleMessage({
        type: WorkerInType.CloseToplevel,
        ...toplevelTarget(h.emitted, 12),
      })
      await h.waitFor(() =>
        h
          .decodeClientEvents(1)
          .some((e) => e.objectId === 12 && e.opcode === XdgToplevelEvent.Close),
      )

      // Disconnect client via EOF -> releases retained readFileHandle and transfer handle
      h.pushClientData(1, new Uint8Array(0))
      await h.waitFor(() => h.emitted.some((m) => m.type === WorkerOutType.ClientDisconnected))
      await h.waitFor(() => h.closedFiles.length > 0 && h.releasedTransfers.length > 0)
      expect(h.closedFiles).toEqual([100])
      expect(h.releasedTransfers).toEqual(['memfd-1'])
    } finally {
      h.dispose()
    }
  })

  test('batches parent and synchronized subsurface commits into one atomic SurfaceTreeCommit', async () => {
    const h = createHarness()
    try {
      h.acceptClient(1)
      h.pushClientData(
        1,
        concatWaylandBytes([
          encodeWaylandReq(1, InterfaceName.WlDisplay, WlDisplayRequest.GetRegistry, [2]),
          bindWaylandGlobal(1, InterfaceName.WlCompositor, 6, 3),
          bindWaylandGlobal(2, InterfaceName.WlSubcompositor, 1, 4),
          bindWaylandGlobal(3, InterfaceName.WlShm, 1, 5),
          encodeWaylandReq(3, InterfaceName.WlCompositor, 0, [10]),
          encodeWaylandReq(3, InterfaceName.WlCompositor, 0, [11]),
          encodeWaylandReq(
            4,
            InterfaceName.WlSubcompositor,
            WlSubcompositorRequest.GetSubsurface,
            [12, 11, 10],
          ),
          encodeWaylandReq(
            12,
            InterfaceName.WlSubsurface,
            WlSubsurfaceRequest.SetPosition,
            [8, 12],
          ),
          encodeWaylandReq(5, InterfaceName.WlShm, WlShmRequest.CreatePool, [20, 0, 16 * 16 * 4]),
          encodeWaylandReq(20, InterfaceName.WlShmPool, WlShmPoolRequest.CreateBuffer, [
            21,
            0,
            16,
            16,
            16 * 4,
            WlShmFormat.Argb8888,
          ]),
          encodeWaylandReq(11, InterfaceName.WlSurface, WlSurfaceRequest.Attach, [21, 0, 0]),
          encodeWaylandReq(11, InterfaceName.WlSurface, WlSurfaceRequest.Commit),
          encodeWaylandReq(10, InterfaceName.WlSurface, WlSurfaceRequest.Attach, [21, 0, 0]),
          encodeWaylandReq(10, InterfaceName.WlSurface, WlSurfaceRequest.Commit),
        ]),
        [{ id: 'memfd-tree', readable: true, pipe: false }],
      )

      await h.waitFor(() => h.emitted.some((m) => m.type === WorkerOutType.SurfaceTreeCommit))
      const tree = h.emitted.find((m) => m.type === WorkerOutType.SurfaceTreeCommit)!
      expect(tree.group).toBe(1)
      expect(tree.updates.map((u) => u.surfaceId)).toEqual([10, 11])
    } finally {
      h.dispose()
    }
  })

  test('fails invalid pipe shm fd and readRects truncation without harming sibling clients', async () => {
    const h = createHarness()
    try {
      h.acceptClient(1)
      h.acceptClient(2)

      // Client 1 passes a pipe FD to wl_shm.create_pool
      h.pushClientData(1, buildSimpleShmCommit(16, WlShmFormat.Xrgb8888), [
        { id: 'pipe-bad', readable: true, pipe: true },
      ])

      await h.waitFor(() =>
        h.emitted.some((m) => m.type === WorkerOutType.ClientDisconnected && m.connectionGen === 1),
      )
      // The error and the released handle cross the listener port after the disconnect is emitted.
      await h.waitFor(() =>
        h.decodeClientEvents(1).some((e) => e.objectId === 1 && e.opcode === WlDisplayEvent.Error),
      )
      await h.waitFor(() => h.releasedTransfers.includes('pipe-bad'))

      // Client 2 fails on truncated readRects
      h.setFailReadRects(true)
      h.pushClientData(2, buildSimpleShmCommit(16, WlShmFormat.Xrgb8888), [
        { id: 'memfd-trunc', readable: true, pipe: false },
      ])
      await h.waitFor(() =>
        h.emitted.some((m) => m.type === WorkerOutType.ClientDisconnected && m.connectionGen === 2),
      )
      await h.waitFor(() => h.releasedTransfers.includes('memfd-trunc'))
      expect(WlShmError.InvalidFd).toBe(2)
    } finally {
      h.dispose()
    }
  })

  test('drains more than 64 requests sent in one chunk across fair turns without stalling', async () => {
    const h = createHarness()
    try {
      h.acceptClient(1)
      const syncs: Uint8Array[] = []
      for (let i = 0; i < 100; i++) {
        syncs.push(encodeWaylandReq(1, InterfaceName.WlDisplay, WlDisplayRequest.Sync, [2 + i]))
      }
      h.pushClientData(1, concatWaylandBytes(syncs))

      await h.waitFor(() => {
        const done = h
          .decodeClientEvents(1)
          .filter((e) => e.opcode === WlCallbackEvent.Done && e.objectId >= 2 && e.objectId <= 101)
        return done.length === 100
      })
      const doneIds = h
        .decodeClientEvents(1)
        .filter((e) => e.opcode === WlCallbackEvent.Done && e.objectId >= 2 && e.objectId <= 101)
        .map((e) => e.objectId)
      expect(doneIds.length).toBe(100)
    } finally {
      h.dispose()
    }
  })

  test('bare commits without a new attach do not re-read released buffers or emit duplicate releases', async () => {
    const h = createHarness()
    try {
      h.acceptClient(1)
      h.pushClientData(1, buildSimpleShmCommit(16, WlShmFormat.Xrgb8888), [
        { id: 'memfd-once', readable: true, pipe: false },
      ])
      await h.waitFor(() =>
        h
          .decodeClientEvents(1)
          .some((e) => e.objectId === 21 && e.opcode === WlBufferEvent.Release),
      )
      expect(h.readRectCalls.length).toBe(1)

      // Two bare commits (one with damage + frame callback, one empty) with no new attach.
      h.pushClientData(
        1,
        concatWaylandBytes([
          encodeWaylandReq(
            10,
            InterfaceName.WlSurface,
            WlSurfaceRequest.DamageBuffer,
            [0, 0, 8, 8],
          ),
          encodeWaylandReq(10, InterfaceName.WlSurface, WlSurfaceRequest.Frame, [40]),
          encodeWaylandReq(10, InterfaceName.WlSurface, WlSurfaceRequest.Commit),
          encodeWaylandReq(10, InterfaceName.WlSurface, WlSurfaceRequest.Commit),
        ]),
      )
      await h.waitFor(
        () => h.emitted.filter((m) => m.type === WorkerOutType.SurfaceCommit).length >= 3,
      )
      const releases = h
        .decodeClientEvents(1)
        .filter((e) => e.objectId === 21 && e.opcode === WlBufferEvent.Release)
      expect(releases.length).toBe(1)
      expect(h.readRectCalls.length).toBe(1)
      const commits = h.emitted.filter(
        (m): m is Extract<WorkerOutMessage, { type: typeof WorkerOutType.SurfaceCommit }> =>
          m.type === WorkerOutType.SurfaceCommit,
      )
      expect(commits.every((c) => !c.payload.unmapped)).toBe(true)
    } finally {
      h.dispose()
    }
  })
  test('coalesces rapid ConfigureToplevel bursts in the worker until ack_configure arrives', async () => {
    const h = createHarness()
    try {
      h.acceptClient(1)
      h.pushClientData(1, buildToplevelSetupBatch('coalesce'))
      await h.waitFor(() => h.emitted.some((m) => m.type === WorkerOutType.ToplevelRegistered))

      // Ack initial 0x0 configure (serial 1) and sync so pendingConfigures is drained before the burst.
      h.pushClientData(
        1,
        concatWaylandBytes([
          encodeWaylandReq(11, InterfaceName.XdgSurface, XdgSurfaceRequest.AckConfigure, [1]),
          encodeWaylandReq(1, InterfaceName.WlDisplay, WlDisplayRequest.Sync, [41]),
        ]),
      )
      await h.waitFor(() =>
        h.decodeClientEvents(1).some((e) => e.objectId === 41 && e.opcode === WlCallbackEvent.Done),
      )

      const decodeConfigureSerials = () =>
        h
          .decodeClientFrames(1)
          .filter(
            (e) => e.objectId === 11 && e.opcode === XdgSurfaceEvent.Configure && e.size >= 12,
          )
          .map((e) => e.view.getUint32(e.payloadOffset, true))
      const beforeCount = decodeConfigureSerials().length

      // Send a burst of 20 WM configures: only the first should be emitted immediately.
      for (let i = 0; i < 20; i++) {
        h.session.handleMessage({
          type: WorkerInType.ConfigureToplevel,
          ...toplevelTarget(h.emitted, 12),
          configure: {
            width: 400 + i * 10,
            height: 300 + i * 5,
            states: [XdgToplevelState.Activated, XdgToplevelState.Resizing],
            force: false,
            wmSerial: (i + 1) as ConfigureSerial,
          },
        })
      }
      await h.waitFor(() => decodeConfigureSerials().length === beforeCount + 1)
      const firstWmSerial = decodeConfigureSerials()[beforeCount]!
      expect(decodeConfigureSerials().length).toBe(beforeCount + 1)

      // Ack the first WM configure -> flushes exactly one coalesced configure with final size (590x395).
      h.pushClientData(
        1,
        encodeWaylandReq(11, InterfaceName.XdgSurface, XdgSurfaceRequest.AckConfigure, [
          firstWmSerial,
        ]),
      )
      await h.waitFor(() => decodeConfigureSerials().length === beforeCount + 2)
      expect(decodeConfigureSerials().length).toBe(beforeCount + 2)

      // Verify the flushed xdg_toplevel.configure payload carries the final 590x395 dimensions.
      expect(toplevelSizes(h)).toEqual([
        { width: 0, height: 0 },
        { width: 400, height: 300 },
        { width: 590, height: 395 },
      ])
    } finally {
      h.dispose()
    }
  })
})

function toplevelSizes(h: ReturnType<typeof createHarness>) {
  return h
    .decodeClientFrames(1)
    .filter((e) => e.objectId === 12 && e.opcode === XdgToplevelEvent.Configure && e.size >= 16)
    .map((e) => ({
      width: e.view.getInt32(e.payloadOffset, true),
      height: e.view.getInt32(e.payloadOffset + 4, true),
    }))
}

function configureSerials(h: ReturnType<typeof createHarness>) {
  return h
    .decodeClientFrames(1)
    .filter((e) => e.objectId === 11 && e.opcode === XdgSurfaceEvent.Configure && e.size >= 12)
    .map((e) => e.view.getUint32(e.payloadOffset, true))
}

describe('xdg_toplevel state requests', () => {
  function configure(
    h: ReturnType<typeof createHarness>,
    force: boolean,
    wmSerial = 1 as ConfigureSerial,
  ): void {
    h.session.handleMessage({
      type: WorkerInType.ConfigureToplevel,
      ...toplevelTarget(h.emitted, 12),
      configure: {
        width: 400,
        height: 300,
        states: [XdgToplevelState.Activated],
        force,
        wmSerial,
      },
    })
  }

  async function ack(h: ReturnType<typeof createHarness>, serial: number, sync: number) {
    h.pushClientData(
      1,
      concatWaylandBytes([
        encodeWaylandReq(11, InterfaceName.XdgSurface, XdgSurfaceRequest.AckConfigure, [serial]),
        encodeWaylandReq(1, InterfaceName.WlDisplay, WlDisplayRequest.Sync, [sync]),
      ]),
    )
    await h.waitFor(() =>
      h.decodeClientEvents(1).some((e) => e.objectId === sync && e.opcode === WlCallbackEvent.Done),
    )
  }

  test('a commit comes back with the serial of the configure it answers', async () => {
    const h = createHarness()
    try {
      h.acceptClient(1)
      h.pushClientData(1, buildToplevelSetupBatch('serial'))
      await h.waitFor(() => h.emitted.some((m) => m.type === WorkerOutType.ToplevelRegistered))
      await ack(h, 1, 41)
      const answered = 7 as ConfigureSerial
      configure(h, false, answered)
      await h.waitFor(() => configureSerials(h).length === 2)

      const pool = encodeWaylandReq(4, InterfaceName.WlShm, WlShmRequest.CreatePool, [20, 0, 1024])
      h.pushClientData(1, buildShmFrameBatch(configureSerials(h)[1]!, 16, [0, 0, 16, 16], [pool]), [
        { id: 'memfd-1', readable: true, pipe: false },
      ])
      const commits = () =>
        h.emitted.flatMap((m) => (m.type === WorkerOutType.SurfaceCommit ? [m.payload] : []))
      await h.waitFor(() => commits().some((payload) => payload.pixels !== null))
      expect(commits().find((payload) => payload.pixels !== null)!.answers).toBe(answered)
    } finally {
      h.dispose()
    }
  })

  test('a redundant unset_maximized is reported once and its forced reply survives coalescing', async () => {
    const h = createHarness()
    try {
      h.acceptClient(1)
      h.pushClientData(1, buildToplevelSetupBatch('state'))
      await h.waitFor(() => h.emitted.some((m) => m.type === WorkerOutType.ToplevelRegistered))
      await ack(h, 1, 41)

      configure(h, false)
      await h.waitFor(() => configureSerials(h).length === 2)
      const unacked = configureSerials(h)[1]!
      const updates = () => h.emitted.filter((m) => m.type === WorkerOutType.ToplevelUpdated).length
      const updatesBefore = updates()

      h.pushClientData(
        1,
        encodeWaylandReq(12, InterfaceName.XdgToplevel, XdgToplevelRequest.UnsetMaximized),
      )
      await h.waitFor(() => h.emitted.some((m) => m.type === WorkerOutType.ToplevelStateRequested))
      expect(h.emitted.filter((m) => m.type === WorkerOutType.ToplevelStateRequested)).toEqual([
        {
          type: WorkerOutType.ToplevelStateRequested,
          connectionGen: 1,
          toplevelId: 12,
          state: WindowStateKey.Maximized,
          value: false,
        },
      ])
      // Metadata updates never carry state.
      expect(updates()).toBe(updatesBefore)

      // The reply repeats the last configure; a later layout configure must not erase it.
      configure(h, true)
      configure(h, false)
      expect(configureSerials(h)).toHaveLength(2)
      await ack(h, unacked, 42)
      expect(configureSerials(h)).toHaveLength(3)
      expect(toplevelSizes(h).slice(1)).toEqual([
        { width: 400, height: 300 },
        { width: 400, height: 300 },
      ])

      // Without a pending serial: an identical layout configure is dropped, a forced one is sent.
      await ack(h, configureSerials(h)[2]!, 43)
      configure(h, false)
      expect(configureSerials(h)).toHaveLength(3)
      configure(h, true)
      await h.waitFor(() => configureSerials(h).length === 4)
    } finally {
      h.dispose()
    }
  })

  test('state requested before the initial commit rides on ToplevelRegistered', async () => {
    const h = createHarness()
    try {
      h.acceptClient(1)
      h.pushClientData(
        1,
        buildToplevelSetupBatch('early', [
          encodeWaylandReq(12, InterfaceName.XdgToplevel, XdgToplevelRequest.SetFullscreen, [0]),
          encodeWaylandReq(12, InterfaceName.XdgToplevel, XdgToplevelRequest.SetMinimized),
        ]),
      )
      await h.waitFor(() => h.emitted.some((m) => m.type === WorkerOutType.ToplevelRegistered))
      const registered = h.emitted.find((m) => m.type === WorkerOutType.ToplevelRegistered)
      expect(registered).toMatchObject({
        registration: {
          toplevelId: 12,
          requested: { maximized: false, fullscreen: true, minimized: true },
          stateReply: true,
        },
      })
      expect(h.emitted.some((m) => m.type === WorkerOutType.ToplevelStateRequested)).toBe(false)
    } finally {
      h.dispose()
    }
  })
})

test('worker orders bound before sync and waits for GPU publication without reading SHM', async () => {
  const h = createHarness(true)
  try {
    h.acceptClient(1, { generation: 7, graphicsEligible: true })
    const gpu = InterfaceName.WaffleWebgpuSurfaceV1
    const manager = InterfaceName.WaffleWebgpuManagerV1
    const key = { connectionGen: 1, bindingKey: 1, resizeGeneration: 1 }
    h.pushClientData(
      1,
      concatWaylandBytes([
        buildToplevelSetupBatch('gpu'),
        encodeWaylandReq(11, InterfaceName.XdgSurface, XdgSurfaceRequest.AckConfigure, [1]),
        bindWaylandGlobal(12, manager, 1, 15),
        encodeWaylandReq(15, manager, WaffleWebgpuManagerV1Request.GetSurface, [16, 10]),
        encodeWaylandReq(1, InterfaceName.WlDisplay, WlDisplayRequest.Sync, [17]),
      ]),
    )
    await h.waitFor(() => h.emitted.some((m) => m.type === WorkerOutType.GpuBind))
    expect(h.emitted).toContainEqual({
      ...key,
      type: WorkerOutType.GpuBind,
      peer: { pid: 11, generation: 7 },
      surfaceId: 10,
      surfaceIncarnation: 1,
    })
    const events = () => h.decodeClientEvents(1).filter((e) => e.objectId >= 16)
    expect(events()).toEqual([])
    h.session.handleMessage({ ...key, type: WorkerInType.GpuBound, bindingId: 432 })
    await h.waitFor(() => events().length === 2)
    expect(events()).toEqual([
      { objectId: 16, opcode: WaffleWebgpuSurfaceV1Event.Bound },
      { objectId: 17, opcode: WlCallbackEvent.Done },
    ])
    const bound = h.sentChunks.find(
      (chunk) => new DataView(chunk.data.buffer, chunk.data.byteOffset).getUint32(0, true) === 16,
    )!.data
    expect(new DataView(bound.buffer, bound.byteOffset).getUint32(8, true)).toBe(432)
    h.pushClientData(
      1,
      concatWaylandBytes([
        encodeWaylandReq(16, gpu, WaffleWebgpuSurfaceV1Request.RedeemTicket, [21, 5, 1, 64, 64]),
        encodeWaylandReq(10, InterfaceName.WlSurface, WlSurfaceRequest.Attach, [21, 0, 0]),
        encodeWaylandReq(10, InterfaceName.WlSurface, WlSurfaceRequest.Frame, [30]),
        encodeWaylandReq(10, InterfaceName.WlSurface, WlSurfaceRequest.Commit),
        encodeWaylandReq(10, InterfaceName.WlSurface, WlSurfaceRequest.Commit),
      ]),
    )
    const commits = () => h.emitted.filter((m) => m.type === WorkerOutType.SurfaceCommit)
    await h.waitFor(() => commits().length === 3)
    expect(commits()[1]!.payload).toMatchObject({
      unmapped: false,
      gpu: { ticket: 5, bindingKey: 1 },
      logicalWidth: 64,
    })
    expect(commits()[2]!.payload.gpu).toBeUndefined()
    expect(h.readRectCalls).toEqual([])
    h.session.handleMessage({ type: WorkerInType.FrameTick, timestampMs: 1 })
    expect(events()).toHaveLength(2)
    h.session.handleMessage({ ...key, type: WorkerInType.GpuPublished, ticket: 5, timestampMs: 2 })
    await h.waitFor(() => events().length === 4)
    expect(events().slice(2)).toEqual([
      { objectId: 21, opcode: WlBufferEvent.Release },
      { objectId: 30, opcode: WlCallbackEvent.Done },
    ])
    h.session.handleMessage({
      ...key,
      type: WorkerInType.GpuRevoked,
      reason: WaffleWebgpuSurfaceV1RevokeReason.GrantRevoked,
    })
    h.pushClientData(1, encodeWaylandReq(1, InterfaceName.WlDisplay, WlDisplayRequest.Sync, [31]))
    await h.waitFor(() => events().length === 6)
    expect(events().slice(4)).toEqual([
      { objectId: 16, opcode: WaffleWebgpuSurfaceV1Event.Revoked },
      { objectId: 31, opcode: WlCallbackEvent.Done },
    ])
    h.pushClientData(1, new Uint8Array())
    await h.waitFor(() => h.emitted.some((m) => m.type === WorkerOutType.ClientDisconnected))
    expect(h.emitted).toContainEqual({ ...key, type: WorkerOutType.GpuUnbind })
  } finally {
    h.dispose()
  }
})
