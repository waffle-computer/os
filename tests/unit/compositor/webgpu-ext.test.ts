import { describe, expect, test } from 'bun:test'
import {
  InterfaceName as I,
  WaffleWebgpuManagerV1Error as ErrorCode,
  WaffleWebgpuManagerV1Request as Manager,
  WaffleWebgpuSurfaceV1Event as GpuEvent,
  WaffleWebgpuSurfaceV1Request as Gpu,
  WaffleWebgpuSurfaceV1RevokeReason as Reason,
  WaylandServer,
  WlBufferEvent,
  WlBufferRequest,
  WlCallbackEvent,
  WlCompositorRequest,
  WlDisplayError,
  WlDisplayEvent,
  WlDisplayRequest,
  WlOutputEvent,
  WlOutputTransform,
  WlRegistryEvent,
  WlShmRequest,
  WlShmPoolRequest,
  WlShmFormat,
  WlSurfaceRequest as Surface,
  WpFractionalScaleManagerV1Request,
  WpFractionalScaleV1Event,
  WpViewportRequest,
  WpViewporterRequest,
  XdgWmBaseRequest,
  XdgSurfaceRequest,
  XdgSurfaceEvent,
  type OutputConfig,
  type SurfaceCommitEvent,
} from '../../../src/compositor'
import type { GpuTarget } from '../../../src/compositor/ports'
import { NO_CONFIGURE } from '../../../src/wm'
import { MockWaylandClient } from './mock-client'

function harness(
  eligible = true,
  maxBuffersPerClient = 8,
  capable = true,
  output?: Partial<OutputConfig>,
) {
  const binds: GpuTarget[] = []
  const unbinds: number[][] = []
  const abandons: number[][] = []
  const commits: SurfaceCommitEvent[] = []
  const server = new WaylandServer({
    webGpuCapable: capable,
    quotas: { maxBuffersPerClient },
    output,
    sink: {
      closeFd() {},
      onSurfaceCommitted: (events) => commits.push(...events),
      onWebGpuBind: (target) => binds.push(target),
      onWebGpuUnbind: (...args) => unbinds.push(args),
      onWebGpuAbandonTicket: (...args) => abandons.push(args),
    },
  })
  const client = new MockWaylandClient()
  const peer = {
    credentials: { pid: 42, uid: 1000, gid: 1000 },
    generation: 7,
    graphicsEligible: eligible,
  }
  const conn = server.accept({ ...client.transport, peer })
  function request(id: number, opcode: number, args: number[] = []) {
    const { bytes, fds } = client.req(id, client.ifaceById.get(id)!, opcode, args)
    conn.feed(bytes, fds)
    conn.dispatchBatch()
  }
  client.ifaceById.set(2, I.WlRegistry)
  request(1, WlDisplayRequest.GetRegistry, [2])
  const global = client
    .drainEvents()
    .find((e) => e.opcode === WlRegistryEvent.Global && e.args[1] === I.WaffleWebgpuManagerV1)
  expect(Boolean(global)).toBe(eligible && capable)
  conn.feed(client.bind(1, I.WlCompositor, 6, 10).bytes)
  conn.feed(client.bind(12, I.WaffleWebgpuManagerV1, 1, 15).bytes)
  conn.dispatchBatch()
  function bind(id: number, key: number) {
    client.ifaceById.set(id, I.WlSurface)
    client.ifaceById.set(id + 10, I.WaffleWebgpuSurfaceV1)
    request(10, WlCompositorRequest.CreateSurface, [id])
    request(15, Manager.GetSurface, [id + 10, id])
    expect(client.drainEvents()).toEqual([])
    conn.webGpu.acknowledge(key, 1, 80 + key)
    expect(client.drainEvents()).toEqual([
      { objectId: id + 10, opcode: GpuEvent.Bound, args: [80 + key, 1] },
    ])
  }
  function redeem(buffer: number, ticket: number, generation = 1, width = 640, height = 480) {
    client.ifaceById.set(buffer, I.WlBuffer)
    request(30, Gpu.RedeemTicket, [buffer, ticket, generation, width, height])
  }
  /** Draws a surface whose binding was revoked, on a new one. */
  function drawRebound(id: number, key: number, width: number, height: number) {
    const gpu = id + 11
    const buffer = 49
    request(id + 10, Gpu.Destroy)
    client.ifaceById.set(gpu, I.WaffleWebgpuSurfaceV1)
    client.ifaceById.set(buffer, I.WlBuffer)
    request(15, Manager.GetSurface, [gpu, id])
    conn.webGpu.acknowledge(key, 1, 80 + key)
    request(gpu, Gpu.RedeemTicket, [buffer, 900, 1, width, height])
    request(id, Surface.Attach, [buffer, 0, 0])
    request(id, Surface.Commit)
  }
  const error = () =>
    client.drainEvents().find((e) => e.objectId === 1 && e.opcode === WlDisplayEvent.Error)?.args[1]
  return {
    server,
    conn,
    client,
    bind,
    redeem,
    drawRebound,
    request,
    binds,
    unbinds,
    abandons,
    commits,
    error,
  }
}

test('ineligible peers cannot discover or guess the GPU global', () => {
  const h = harness(false)
  expect(h.error()).toBe(WlDisplayError.InvalidObject)
  h.server.dispose()
})

test('an eligible peer cannot discover or guess the global on an engine without WebGPU', () => {
  const h = harness(true, 8, false)
  expect(h.error()).toBe(WlDisplayError.InvalidObject)
  h.server.dispose()
})

test('only publication releases the buffer and completes its frame callbacks', () => {
  const h = harness()
  h.bind(20, 1)
  expect(h.binds).toEqual([
    {
      connectionGen: 1,
      surfaceId: 20,
      surfaceIncarnation: 1,
      bindingKey: 1,
      resizeGeneration: 1,
      peer: { pid: 42, generation: 7 },
    },
  ])
  h.redeem(40, 101)
  h.request(20, Surface.Attach, [40, 0, 0])
  h.client.ifaceById.set(60, I.WlCallback)
  h.request(20, Surface.Frame, [60])
  h.request(20, Surface.Commit)
  expect(h.commits[0]?.webGpuBuffer).toMatchObject({
    bufferId: 40,
    bindingKey: 1,
    ticket: 101,
    resizeGeneration: 1,
  })
  h.conn.tickFrame(42)
  h.conn.webGpu.published(1, 2, 101, 43)
  h.conn.webGpu.published(1, 1, 99, 44)
  expect(h.client.drainEvents()).toEqual([])
  h.conn.webGpu.published(1, 1, 101, 45)
  expect(h.client.drainEvents().slice(0, 2)).toEqual([
    { objectId: 40, opcode: WlBufferEvent.Release, args: [] },
    { objectId: 60, opcode: WlCallbackEvent.Done, args: [45] },
  ])
  h.conn.webGpu.published(1, 1, 101, 46)
  h.conn.tickFrame(47)
  expect(h.client.drainEvents()).toEqual([])
  h.server.dispose()
})

test('explicit and replaced tickets are abandoned once, resize retires only one window', () => {
  const h = harness()
  h.bind(20, 1)
  h.bind(21, 2)
  h.request(30, Gpu.AbandonTicket, [100, 1])
  h.request(30, Gpu.AbandonTicket, [100, 1])
  for (const id of [40, 41]) {
    h.redeem(id, id + 61)
    h.request(20, Surface.Attach, [id, 0, 0])
  }
  const surface = h.conn.surfaces.get(20)!
  h.conn.webGpu.resize(surface, { width: 640, height: 480 }, null)
  h.conn.webGpu.resize(surface, { width: 800, height: 600 }, null)
  expect(h.abandons).toEqual([
    [1, 1, 1, 100],
    [1, 1, 1, 101],
    [1, 1, 1, 102],
  ])
  expect(h.unbinds).toEqual([[1, 1, 1]])
  expect(surface.resizeGeneration).toBe(2)
  expect(h.client.drainEvents()).toContainEqual({
    objectId: 30,
    opcode: GpuEvent.Revoked,
    args: [Reason.Resized],
  })
  expect(h.conn.dead).toBe(false)
  h.request(31, Gpu.Destroy)
  expect(h.unbinds).toEqual([
    [1, 1, 1],
    [1, 2, 1],
  ])
  h.server.dispose()
})

for (const [name, ticket, generation, expected] of [
  ['sentinel', 0, 1, ErrorCode.InvalidTicket],
  ['duplicate', 5, 1, ErrorCode.InvalidTicket],
  ['stale', 6, 2, ErrorCode.StaleGeneration],
] as const) {
  test(`rejects ${name} tickets`, () => {
    const h = harness()
    h.bind(20, 1)
    h.redeem(40, 5)
    h.redeem(41, ticket, generation)
    expect(h.error()).toBe(expected)
    expect(h.abandons).toEqual([[1, 1, 1, 5]])
    h.server.dispose()
  })
}

test('cross-surface attach fails and disconnect releases both bindings', () => {
  const h = harness()
  h.bind(20, 1)
  h.bind(21, 2)
  h.redeem(40, 55)
  h.request(21, Surface.Attach, [40, 0, 0])
  expect(h.error()).toBe(ErrorCode.InvalidSurface)
  expect(h.unbinds).toHaveLength(2)
  h.server.dispose()
})

test('a destroyed buffer remains charged until publication and never releases a reused ID', () => {
  const h = harness(true, 1)
  h.bind(20, 1)
  h.redeem(40, 1)
  h.request(20, Surface.Attach, [40, 0, 0])
  h.request(20, Surface.Commit)
  h.request(40, WlBufferRequest.Destroy)
  expect(h.conn.webGpu.bufferCount).toBe(1)
  h.client.drainEvents()
  h.conn.webGpu.published(1, 1, 1, 30)
  expect(h.client.drainEvents()).toEqual([])
  expect(h.conn.webGpu.bufferCount).toBe(0)
  h.redeem(40, 2)
  h.redeem(41, 3)
  expect(h.error()).toBe(WlDisplayError.NoMemory)
  h.server.dispose()
})

test('destroy cancels an outstanding bind and a recycled surface cannot receive the late reply', () => {
  const h = harness()
  h.client.ifaceById.set(20, I.WlSurface)
  h.client.ifaceById.set(30, I.WaffleWebgpuSurfaceV1)
  h.request(10, WlCompositorRequest.CreateSurface, [20])
  h.request(15, Manager.GetSurface, [30, 20])
  h.request(20, Surface.Destroy)
  expect(h.unbinds).toEqual([[1, 1, 1]])
  h.client.drainEvents()
  h.request(10, WlCompositorRequest.CreateSurface, [20])
  h.client.ifaceById.set(31, I.WaffleWebgpuSurfaceV1)
  h.request(15, Manager.GetSurface, [31, 20])
  h.conn.webGpu.acknowledge(1, 1, 99)
  expect(h.client.drainEvents()).toEqual([])
  h.conn.webGpu.acknowledge(2, 1, 100)
  expect(h.client.drainEvents()).toEqual([{ objectId: 31, opcode: GpuEvent.Bound, args: [100, 1] }])
  h.server.dispose()
})

function withShmSibling() {
  const h = harness()
  h.bind(20, 1)
  h.conn.feed(h.client.bind(3, I.WlShm, 1, 11).bytes)
  h.client.ifaceById.set(21, I.WlSurface)
  h.client.ifaceById.set(50, I.WlShmPool)
  h.client.ifaceById.set(51, I.WlBuffer)
  h.request(10, WlCompositorRequest.CreateSurface, [21])
  h.request(11, WlShmRequest.CreatePool, [50, 501, 256])
  h.request(50, WlShmPoolRequest.CreateBuffer, [51, 0, 8, 8, 32, WlShmFormat.Xrgb8888])
  for (const surface of [20, 21]) {
    h.request(surface, Surface.Attach, [51, 0, 0])
    h.request(surface, Surface.Commit)
  }
  h.client.drainEvents()
  return h
}

for (const stage of ['before redeem', 'before attach', 'before commit'] as const) {
  test(`revoking ${stage} leaves the buffer inert and sibling SHM usable`, () => {
    const h = withShmSibling()
    const revoke = () => h.conn.webGpu.revokeBinding(1, Reason.GrantRevoked)
    if (stage === 'before redeem') revoke()
    h.redeem(40, 5)
    if (stage === 'before attach') revoke()
    h.request(20, Surface.Attach, [40, 0, 0])
    if (stage === 'before commit') revoke()
    h.request(20, Surface.Commit)
    h.request(30, Gpu.AbandonTicket, [6, 1])
    h.request(40, WlBufferRequest.Destroy)
    h.request(30, Gpu.Destroy)
    h.request(21, Surface.Commit)
    const events = h.client.drainEvents()
    expect(events.filter((e) => e.objectId === 1 && e.opcode === WlDisplayEvent.Error)).toEqual([])
    expect(h.conn.dead).toBe(false)
    expect(events.filter((e) => e.objectId === 40)).toEqual([
      { objectId: 40, opcode: WlBufferEvent.Release, args: [] },
    ])
    expect(h.conn.surfaces.get(20)?.committedBuffer?.id).toBe(51)
    expect(h.commits.at(-1)).toMatchObject({ surfaceId: 21, buffer: { bufferId: 51 } })
    expect(h.commits.some((event) => event.webGpuBuffer !== null)).toBe(false)
    expect(h.conn.webGpu.bufferCount).toBe(0)
    expect(h.abandons.some((args) => args[3] === 6)).toBe(false)
    h.server.dispose()
  })
}

function publishingFrame() {
  const h = harness()
  h.bind(20, 1)
  h.redeem(40, 5)
  h.request(20, Surface.Attach, [40, 0, 0])
  for (const callback of [60, 61]) {
    h.client.ifaceById.set(callback, I.WlCallback)
    h.request(20, Surface.Frame, [callback])
    h.request(20, Surface.Commit)
  }
  expect(h.client.drainEvents()).toEqual([])
  return h
}

for (const cause of ['resize', 'abort'] as const) {
  test(`${cause} finishes publishing buffers and live frame callbacks once`, () => {
    const h = publishingFrame()
    const surface = h.conn.surfaces.get(20)!
    const drawn = { width: 640, height: 480 }
    if (cause === 'resize') h.conn.webGpu.resize(surface, { width: 800, height: 600 }, drawn)
    else h.conn.webGpu.revokeBinding(1, Reason.GrantRevoked)
    const events = h.client.drainEvents()
    expect(events.filter((e) => e.objectId === 40)).toEqual([
      { objectId: 40, opcode: WlBufferEvent.Release, args: [] },
    ])
    expect(events.filter((e) => e.objectId >= 60)).toEqual(
      [60, 61].map((objectId) => ({
        objectId,
        opcode: WlCallbackEvent.Done,
        args: [expect.any(Number)],
      })),
    )
    expect(surface.publishingCallbacks).toBe(0)
    h.conn.webGpu.published(1, 1, 5, 100)
    h.conn.tickFrame(101)
    expect(h.client.drainEvents()).toEqual([])
    h.server.dispose()
  })
}

test('destroyed surfaces retire callbacks without done, and destroyed buffers never release', () => {
  const h = publishingFrame()
  h.request(40, WlBufferRequest.Destroy)
  h.request(20, Surface.Destroy)
  h.conn.webGpu.published(1, 1, 5, 100)
  h.conn.tickFrame(101)
  expect(h.client.drainEvents().filter((e) => e.objectId >= 40)).toEqual([])
  expect(h.conn.webGpu.bufferCount).toBe(0)
  h.server.dispose()
})

/** A window whose first frame, sent with a window geometry, was revoked. */
function revokedFirstFrame() {
  const h = harness()
  h.bind(20, 1)
  h.conn.feed(h.client.bind(4, I.XdgWmBase, 6, 12).bytes)
  h.client.ifaceById.set(22, I.XdgSurface)
  h.client.ifaceById.set(23, I.XdgToplevel)
  h.client.ifaceById.set(60, I.WlCallback)
  h.request(12, XdgWmBaseRequest.GetXdgSurface, [22, 20])
  h.request(22, XdgSurfaceRequest.GetToplevel, [23])
  h.request(20, Surface.Commit)
  const config = h.client
    .drainEvents()
    .find((e) => e.objectId === 22 && e.opcode === XdgSurfaceEvent.Configure)!
  h.request(22, XdgSurfaceRequest.AckConfigure, [config.args[0] as number])
  h.conn.webGpu.revokeBinding(1, Reason.GrantRevoked)
  h.request(22, XdgSurfaceRequest.SetWindowGeometry, [0, 0, 640, 480])
  for (const id of [40, 41]) {
    h.redeem(id, id)
    h.request(20, Surface.Attach, [id, 0, 0])
  }
  h.request(20, Surface.Frame, [60])
  h.request(20, Surface.Commit)
  return h
}

const FIRST_GEOMETRY = { x: 0, y: 0, width: 640, height: 480 }

test('a revoked first frame counts for the window geometry and releases its buffers', () => {
  const h = revokedFirstFrame()
  expect(h.conn.dead).toBe(false)
  expect(h.commits.at(-1)).toMatchObject({ windowGeometry: FIRST_GEOMETRY, frameMissing: true })
  const events = h.client.drainEvents().filter((e) => e.objectId >= 40)
  expect(events).toEqual([
    { objectId: 40, opcode: WlBufferEvent.Release, args: [] },
    { objectId: 41, opcode: WlBufferEvent.Release, args: [] },
    { objectId: 60, opcode: WlCallbackEvent.Done, args: [expect.any(Number)] },
  ])
  expect(h.abandons).toEqual([])

  // To the client that frame was drawn, so it may commit without a buffer from here on.
  h.request(20, Surface.Commit)
  expect(h.conn.dead).toBe(false)
  h.drawRebound(20, 2, 600, 400)
  expect(h.commits.at(-1)?.windowGeometry).toEqual(FIRST_GEOMETRY)
  h.server.dispose()
})

test('after a revoked first frame, a window geometry set again counts at once', () => {
  const h = revokedFirstFrame()
  const set = { x: 10, y: 10, width: 600, height: 400 }
  h.request(22, XdgSurfaceRequest.SetWindowGeometry, [set.x, set.y, set.width, set.height])
  h.request(20, Surface.Commit)
  expect(h.conn.dead).toBe(false)
  expect(h.commits.at(-1)?.windowGeometry).toEqual(set)
  h.drawRebound(20, 2, 700, 500)
  expect(h.commits.at(-1)?.windowGeometry).toEqual(set)
  h.server.dispose()
})

test('a revoked first frame that is taken away ends the window, which then opens anew', () => {
  const h = revokedFirstFrame()
  h.client.drainEvents()
  h.request(20, Surface.Attach, [0, 0, 0])
  h.request(20, Surface.Commit)
  const configures = () =>
    h.client
      .drainEvents()
      .filter((e) => e.objectId === 22 && e.opcode === XdgSurfaceEvent.Configure)
  expect(configures()).toEqual([])
  h.request(20, Surface.Commit)
  const [configure, ...others] = configures()
  expect(others).toEqual([])
  h.request(22, XdgSurfaceRequest.AckConfigure, [configure!.args[0] as number])
  h.drawRebound(20, 2, 700, 500)
  expect(h.conn.dead).toBe(false)
  expect(h.commits.at(-1)?.windowGeometry).toBeNull()
  h.server.dispose()
})

function setupMappedWebGpuToplevel(options: {
  readonly bufferWidth: number
  readonly bufferHeight: number
  readonly scale?: number
  readonly transform?: number
  readonly viewportDestination?: { readonly width: number; readonly height: number }
  readonly windowGeometry?: readonly [number, number, number, number]
}) {
  const h = harness()
  h.bind(20, 1)
  h.conn.feed(h.client.bind(4, I.XdgWmBase, 6, 12).bytes)
  h.conn.dispatchBatch()
  h.client.ifaceById.set(22, I.XdgSurface)
  h.client.ifaceById.set(23, I.XdgToplevel)
  h.request(12, XdgWmBaseRequest.GetXdgSurface, [22, 20])
  h.request(22, XdgSurfaceRequest.GetToplevel, [23])
  h.request(20, Surface.Commit)
  const initialConfig = h.client
    .drainEvents()
    .find((e) => e.objectId === 22 && e.opcode === XdgSurfaceEvent.Configure)!
  h.request(22, XdgSurfaceRequest.AckConfigure, [initialConfig.args[0] as number])

  if (options.scale !== undefined) {
    h.request(20, Surface.SetBufferScale, [options.scale])
  }
  if (options.transform !== undefined) {
    h.request(20, Surface.SetBufferTransform, [options.transform])
  }
  if (options.viewportDestination) {
    h.conn.feed(h.client.bind(8, I.WpViewporter, 1, 13).bytes)
    h.conn.dispatchBatch()
    h.client.ifaceById.set(24, I.WpViewport)
    h.request(13, WpViewporterRequest.GetViewport, [24, 20])
    h.request(24, WpViewportRequest.SetDestination, [
      options.viewportDestination.width,
      options.viewportDestination.height,
    ])
  }

  if (options.windowGeometry) {
    h.request(22, XdgSurfaceRequest.SetWindowGeometry, options.windowGeometry.slice())
  }
  h.redeem(40, 101, 1, options.bufferWidth, options.bufferHeight)
  h.request(20, Surface.Attach, [40, 0, 0])
  h.request(20, Surface.Commit)
  h.client.drainEvents()

  function configureAndAck(width: number, height: number) {
    const toplevel = h.conn.getToplevel(23)!
    const serial = h.conn.sendToplevelConfigure(toplevel, width, height, [], NO_CONFIGURE)
    h.client.drainEvents()
    h.request(22, XdgSurfaceRequest.AckConfigure, [serial])
  }

  return { h, configureAndAck }
}

test('a revoked frame sets the window geometry that came with it, for the next frame too', () => {
  const { h } = setupMappedWebGpuToplevel({ bufferWidth: 640, bufferHeight: 480 })
  const set = { x: 10, y: 10, width: 700, height: 500 }
  h.request(22, XdgSurfaceRequest.SetWindowGeometry, [10, 10, 700, 500])
  h.redeem(41, 102, 1, 720, 520)
  h.request(20, Surface.Attach, [41, 0, 0])
  h.conn.webGpu.revokeBinding(1, Reason.GrantRevoked)
  h.request(20, Surface.Commit)
  expect(h.commits.at(-1)).toMatchObject({ windowGeometry: set, frameMissing: true })
  h.request(20, Surface.Commit)
  expect(h.commits.at(-1)?.windowGeometry).toEqual(set)
  h.drawRebound(20, 2, 720, 520)
  expect(h.commits.at(-1)).toMatchObject({ windowGeometry: set, frameMissing: false })
  h.server.dispose()
})

test('a geometry set again before the frame after a revoked one is not cut to the old image', () => {
  const { h } = setupMappedWebGpuToplevel({ bufferWidth: 200, bufferHeight: 200 })
  const window = () => h.commits.at(-1)?.windowGeometry
  h.request(22, XdgSurfaceRequest.SetWindowGeometry, [250, 250, 400, 300])
  h.redeem(41, 102, 1, 800, 600)
  h.request(20, Surface.Attach, [41, 0, 0])
  h.conn.webGpu.revokeBinding(1, Reason.GrantRevoked)
  h.request(20, Surface.Commit)
  h.request(22, XdgSurfaceRequest.SetWindowGeometry, [260, 250, 400, 300])
  h.request(20, Surface.Commit)
  expect(h.conn.dead).toBe(false)
  const set = { x: 260, y: 250, width: 400, height: 300 }
  expect(window()).toEqual(set)
  // A later frame that is revoked too, without a geometry, leaves that as it is.
  h.redeem(42, 103, 1, 800, 600)
  h.request(20, Surface.Attach, [42, 0, 0])
  h.request(20, Surface.Commit)
  h.request(20, Surface.Commit)
  expect(window()).toEqual(set)
  h.drawRebound(20, 2, 800, 600)
  expect(window()).toEqual(set)
  h.server.dispose()
})

for (const scenario of [
  {
    name: 'HiDPI buffer_scale=2 ack_configure matching logical size preserves binding until real resize',
    options: { bufferWidth: 640, bufferHeight: 480, scale: 2 },
    verifyRealResize: true,
  },
  {
    name: 'wp_viewport.set_destination ack_configure matching logical size preserves binding until real resize',
    options: {
      bufferWidth: 640,
      bufferHeight: 480,
      viewportDestination: { width: 320, height: 240 },
    },
    verifyRealResize: true,
  },
  {
    name: 'a client-drawn shadow outside the window geometry preserves the binding until real resize',
    options: { bufferWidth: 360, bufferHeight: 280, windowGeometry: [20, 15, 320, 240] },
    verifyRealResize: true,
  },
  {
    name: 'rotated buffer_transform=90 at scale=2 ack_configure matching logical size preserves binding',
    options: {
      bufferWidth: 480,
      bufferHeight: 640,
      scale: 2,
      transform: WlOutputTransform.V90,
    },
    verifyRealResize: false,
  },
] as const) {
  test(scenario.name, () => {
    const { h, configureAndAck } = setupMappedWebGpuToplevel(scenario.options)
    const surface = h.conn.surfaces.get(20)!

    configureAndAck(320, 240)
    expect(surface.resizeGeneration).toBe(1)
    expect(h.unbinds).toEqual([])
    expect(h.client.drainEvents()).toEqual([])

    if (scenario.verifyRealResize) {
      configureAndAck(400, 300)
      expect(surface.resizeGeneration).toBe(2)
      expect(h.unbinds).toEqual([[1, 1, 1]])
      expect(h.client.drainEvents()).toContainEqual({
        objectId: 30,
        opcode: GpuEvent.Revoked,
        args: [Reason.Resized],
      })
    }
    h.server.dispose()
  })
}

describe('the binding of a window that draws at a size of its own', () => {
  const configured = { width: 320, height: 240 }
  const own = { width: 300, height: 220 }

  function drawOwnSize() {
    const { h, configureAndAck } = setupMappedWebGpuToplevel({
      bufferWidth: configured.width,
      bufferHeight: configured.height,
    })
    configureAndAck(configured.width, configured.height)
    h.redeem(41, 102, 1, own.width, own.height)
    h.request(20, Surface.Attach, [41, 0, 0])
    h.request(20, Surface.Commit)
    expect(h.unbinds).toEqual([])
    return { h, configureAndAck }
  }

  for (const { name, size } of [
    { name: 'that size', size: own },
    { name: 'the size it was asked for before', size: configured },
  ]) {
    test(`stays when the window is asked for ${name}`, () => {
      const { h, configureAndAck } = drawOwnSize()
      configureAndAck(size.width, size.height)
      expect(h.unbinds).toEqual([])
      configureAndAck(400, 300)
      expect(h.unbinds).toEqual([[1, 1, 1]])
      h.server.dispose()
    })
  }

  test('ends when the window is asked for its old size before it has drawn the new one', () => {
    const { h, configureAndAck } = drawOwnSize()
    configureAndAck(400, 300)
    h.request(30, Gpu.Destroy)
    h.client.ifaceById.set(31, I.WaffleWebgpuSurfaceV1)
    h.request(15, Manager.GetSurface, [31, 20])
    configureAndAck(own.width, own.height)
    expect(h.unbinds).toEqual([
      [1, 1, 1],
      [1, 2, 2],
    ])
    h.server.dispose()
  })
})

test('wl_output.scale ceils fractional output scale while wp_fractional_scale_v1 sends exact 120ths', () => {
  const h = harness(true, 8, true, { scale: 1.5 })
  h.conn.feed(h.client.bind(5, I.WlOutput, 4, 14).bytes)
  h.conn.feed(h.client.bind(9, I.WpFractionalScaleManagerV1, 1, 16).bytes)
  h.conn.dispatchBatch()
  const initialOutputEvents = h.client.drainEvents()
  expect(initialOutputEvents).toContainEqual({
    objectId: 14,
    opcode: WlOutputEvent.Scale,
    args: [2],
  })

  h.client.ifaceById.set(20, I.WlSurface)
  h.client.ifaceById.set(25, I.WpFractionalScaleV1)
  h.request(10, WlCompositorRequest.CreateSurface, [20])
  h.request(16, WpFractionalScaleManagerV1Request.GetFractionalScale, [25, 20])
  expect(h.client.drainEvents()).toContainEqual({
    objectId: 25,
    opcode: WpFractionalScaleV1Event.PreferredScale,
    args: [180],
  })

  h.server.updateOutput({ scale: 1.25 })
  const updatedEvents = h.client.drainEvents()
  expect(updatedEvents).toContainEqual({
    objectId: 14,
    opcode: WlOutputEvent.Scale,
    args: [2],
  })
  expect(updatedEvents).toContainEqual({
    objectId: 25,
    opcode: WpFractionalScaleV1Event.PreferredScale,
    args: [150],
  })
  h.server.dispose()
})

for (const mode of ['destroy', 'replace'] as const) {
  test(`wp_viewport ${mode} before ack preserves committed logical size until commit`, () => {
    const { h, configureAndAck } = setupMappedWebGpuToplevel({
      bufferWidth: 480,
      bufferHeight: 360,
      viewportDestination: { width: 320, height: 240 },
    })
    const surface = h.conn.surfaces.get(20)!

    h.request(24, WpViewportRequest.Destroy)
    if (mode === 'replace') {
      h.client.ifaceById.set(26, I.WpViewport)
      h.request(13, WpViewporterRequest.GetViewport, [26, 20])
      h.request(26, WpViewportRequest.SetDestination, [400, 300])
    }
    h.client.drainEvents()

    configureAndAck(320, 240)
    expect(surface.resizeGeneration).toBe(1)
    expect(h.unbinds).toEqual([])
    expect(h.client.drainEvents()).toEqual([])

    h.request(20, Surface.Commit)
    if (mode === 'replace') {
      expect(surface.committedViewport).toMatchObject({ dstWidth: 400, dstHeight: 300 })
    } else {
      expect(surface.committedViewport).toBeNull()
    }
    h.server.dispose()
  })
}

test('unmapping clears configuredSize so remapping at a new logical size preserves fresh binding', () => {
  const { h, configureAndAck } = setupMappedWebGpuToplevel({
    bufferWidth: 640,
    bufferHeight: 480,
    scale: 2,
  })
  const surface = h.conn.surfaces.get(20)!
  configureAndAck(320, 240)
  expect(surface.configuredSize).toMatchObject({ width: 320, height: 240 })

  // Destroy old binding and unmap with a null buffer.
  h.request(30, Gpu.Destroy)
  h.request(20, Surface.Attach, [0, 0, 0])
  h.request(20, Surface.Commit)
  expect(surface.configuredSize).toBeNull()
  h.client.drainEvents()

  // Complete new initial 0x0 handshake.
  h.request(20, Surface.Commit)
  const remapInit = h.client
    .drainEvents()
    .find((e) => e.objectId === 22 && e.opcode === XdgSurfaceEvent.Configure)!
  h.request(22, XdgSurfaceRequest.AckConfigure, [remapInit.args[0] as number])

  // Create fresh binding and commit 800x600 at scale 2 (400x300 logical).
  h.client.ifaceById.set(32, I.WaffleWebgpuSurfaceV1)
  h.request(15, Manager.GetSurface, [32, 20])
  h.conn.webGpu.acknowledge(2, 1, 82)
  h.client.drainEvents()

  h.client.ifaceById.set(42, I.WlBuffer)
  h.request(32, Gpu.RedeemTicket, [42, 201, 1, 800, 600])
  h.request(20, Surface.Attach, [42, 0, 0])
  h.request(20, Surface.Commit)
  h.client.drainEvents()

  // Matching 400x300 configure preserves the fresh binding.
  configureAndAck(400, 300)
  expect(surface.resizeGeneration).toBe(1)
  expect(h.conn.webGpu.activeBindingCount).toBe(1)
  expect(h.client.drainEvents()).toEqual([])

  // Subsequent genuine resize to 500x350 revokes the fresh binding with Reason.Resized.
  configureAndAck(500, 350)
  expect(surface.resizeGeneration).toBe(2)
  expect(h.conn.webGpu.activeBindingCount).toBe(0)
  expect(h.client.drainEvents()).toContainEqual({
    objectId: 32,
    opcode: GpuEvent.Revoked,
    args: [Reason.Resized],
  })
  h.server.dispose()
})
