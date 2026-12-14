import { expect, test } from 'bun:test'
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
  WlRegistryEvent,
  WlShmRequest,
  WlShmPoolRequest,
  WlShmFormat,
  WlSurfaceRequest as Surface,
  XdgWmBaseRequest,
  XdgSurfaceRequest,
  XdgSurfaceEvent,
  type SurfaceCommitEvent,
} from '../../../src/compositor'
import type { GpuTarget } from '../../../src/compositor/ports'
import { MockWaylandClient } from './mock-client'

function harness(eligible = true, maxBuffersPerClient = 8, capable = true) {
  const binds: GpuTarget[] = []
  const unbinds: number[][] = []
  const abandons: number[][] = []
  const commits: SurfaceCommitEvent[] = []
  const server = new WaylandServer({
    webGpuCapable: capable,
    quotas: { maxBuffersPerClient },
    sink: {
      closeFd() {},
      onSurfaceCommitted: (event) => commits.push(event),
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
  function redeem(buffer: number, ticket: number, generation = 1) {
    client.ifaceById.set(buffer, I.WlBuffer)
    request(30, Gpu.RedeemTicket, [buffer, ticket, generation, 640, 480])
  }
  const error = () =>
    client.drainEvents().find((e) => e.objectId === 1 && e.opcode === WlDisplayEvent.Error)?.args[1]
  return { server, conn, client, bind, redeem, request, binds, unbinds, abandons, commits, error }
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
  h.conn.webGpu.resize(surface, 640, 480)
  h.conn.webGpu.resize(surface, 800, 600)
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
    if (cause === 'resize') h.conn.webGpu.resize(surface, 800, 600)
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
    expect(surface.committedBufferReleased).toBe(true)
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

test('a revoked first frame discards its geometry and releases replaced and committed buffers', () => {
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
  expect(h.conn.dead).toBe(false)
  expect(h.conn.xdgSurfacesBySurface.get(20)?.committedGeometry).toBeNull()
  const events = h.client.drainEvents().filter((e) => e.objectId >= 40)
  expect(events).toEqual([
    { objectId: 40, opcode: WlBufferEvent.Release, args: [] },
    { objectId: 41, opcode: WlBufferEvent.Release, args: [] },
    { objectId: 60, opcode: WlCallbackEvent.Done, args: [expect.any(Number)] },
  ])
  expect(h.abandons).toEqual([])
  h.server.dispose()
})
