import { describe, expect, test } from 'bun:test'
import {
  computePopupGeometry,
  encodeMessage,
  InboundQueue,
  InterfaceName,
  ObjectIdRange,
  PROTOCOL_INTERFACES,
  WaylandServer,
  WlBufferEvent,
  WlBufferRequest,
  WlCallbackEvent,
  WlCompositorRequest,
  WlDataDeviceEvent,
  WlDataDeviceManagerRequest,
  WlDataDeviceRequest,
  WlDataOfferEvent,
  WlDataOfferRequest,
  WlDataSourceEvent,
  WlDataSourceRequest,
  WlDisplayError,
  WlDisplayEvent,
  WlDisplayRequest,
  WlPointerRequest,
  WlRegistryEvent,
  WlRegistryRequest,
  WlSeatRequest,
  WlShmError,
  WlShmEvent,
  WlShmFormat,
  WlShmPoolRequest,
  WlShmRequest,
  WlSubcompositorRequest,
  WlSubsurfaceRequest,
  WlSurfaceRequest,
  XdgPopupEvent,
  XdgPopupRequest,
  XdgPositionerAnchor,
  XdgPositionerConstraintAdjustment,
  XdgPositionerGravity,
  XdgPositionerRequest,
  XdgSurfaceError,
  XdgSurfaceEvent,
  XdgSurfaceRequest,
  XdgToplevelEvent,
  XdgToplevelRequest,
  XdgWmBaseError,
  XdgWmBaseEvent,
  XdgWmBaseRequest,
  type ClientTransport,
  type CompositorSink,
  type CursorUpdateEvent,
  type DecodedArg,
  type EncodeArg,
  type SelectionOfferEvent,
  type SurfaceCommitEvent,
  type ToplevelStateSnapshot,
} from '../../../src/compositor'

interface WireEvent {
  readonly objectId: number
  readonly opcode: number
  readonly args: DecodedArg[]
}

class MockClient {
  readonly sentRaw: { bytes: Uint8Array; fds: number[] }[] = []
  readonly queue = new InboundQueue(1024 * 1024, 256, 65_536)
  readonly ifaceById = new Map<number, string>([[ObjectIdRange.DisplayId, InterfaceName.WlDisplay]])
  closed = false

  readonly transport: ClientTransport = {
    send: (bytes, fds) => {
      this.sentRaw.push({ bytes: bytes.slice(), fds: fds ? fds.slice() : [] })
      this.queue.push(bytes, fds ?? [])
    },
    close: () => {
      this.closed = true
    },
  }

  req(
    objectId: number,
    iface: string,
    opcode: number,
    args: readonly EncodeArg[] = [],
  ): { bytes: Uint8Array; fds: number[] } {
    const spec = PROTOCOL_INTERFACES[iface]!.requests[opcode]!
    return encodeMessage(objectId, opcode, spec, args)
  }

  drainEvents(): WireEvent[] {
    const events: WireEvent[] = []
    while (true) {
      const header = this.queue.peekHeader()
      if (!header || !this.queue.hasMessage(header.size)) break
      const iface = this.ifaceById.get(header.objectId)
      if (!iface) {
        throw new Error(`mock client missing interface map for object ${header.objectId}`)
      }
      const spec = PROTOCOL_INTERFACES[iface]!.events[header.opcode]!
      const args = this.queue.consumeAndDecode(header, spec)
      if (iface === InterfaceName.WlDataDevice && header.opcode === WlDataDeviceEvent.DataOffer) {
        this.ifaceById.set(args[0] as number, InterfaceName.WlDataOffer)
      }
      events.push({ objectId: header.objectId, opcode: header.opcode, args })
    }
    return events
  }
}

function createHarness() {
  const closedFds: number[] = []
  const commits: SurfaceCommitEvent[] = []
  const toplevels: ToplevelStateSnapshot[] = []
  const unmappedToplevels: number[] = []
  const cursors: CursorUpdateEvent[] = []
  const selections: SelectionOfferEvent[] = []
  const disconnected: number[] = []

  const sink: CompositorSink = {
    closeFd: (fd) => closedFds.push(fd),
    onSurfaceCommitted: (ev) => commits.push(ev),
    onToplevelRegistered: (snap) => toplevels.push(snap),
    onToplevelUpdated: (snap) => toplevels.push(snap),
    onToplevelUnmapped: (_gen, id) => unmappedToplevels.push(id),
    onCursorUpdated: (ev) => cursors.push(ev),
    onSelectionChanged: (ev) => selections.push(ev),
    onClientDisconnected: (gen) => disconnected.push(gen),
  }
  const server = new WaylandServer({ sink })
  return {
    server,
    closedFds,
    commits,
    toplevels,
    unmappedToplevels,
    cursors,
    selections,
    disconnected,
  }
}

function bindReq(
  client: MockClient,
  globalName: number,
  iface: string,
  version: number,
  id: number,
) {
  client.ifaceById.set(id, iface)
  return client.req(2, InterfaceName.WlRegistry, WlRegistryRequest.Bind, [
    globalName,
    { interfaceName: iface, version, id },
  ])
}

function feedAll(
  conn: ReturnType<WaylandServer['accept']>,
  messages: readonly { bytes: Uint8Array; fds: number[] }[],
): void {
  for (const msg of messages) {
    conn.feed(msg.bytes, msg.fds)
  }
  conn.dispatchBatch()
}

describe('WaylandServer protocol conformance', () => {
  test('drives full weston-simple-shm lifecycle, pool FD retention, frame ticks, and release', () => {
    const h = createHarness()
    const client = new MockClient()
    const conn = h.server.accept(client.transport)

    // 1. Registry + sync
    client.ifaceById.set(2, InterfaceName.WlRegistry)
    client.ifaceById.set(3, InterfaceName.WlCallback)
    feedAll(conn, [
      client.req(1, InterfaceName.WlDisplay, WlDisplayRequest.GetRegistry, [2]),
      client.req(1, InterfaceName.WlDisplay, WlDisplayRequest.Sync, [3]),
    ])
    const initEvents = client.drainEvents()
    const globals = initEvents.filter(
      (e) => e.objectId === 2 && e.opcode === WlRegistryEvent.Global,
    )
    expect(globals.some((e) => e.args[1] === InterfaceName.WlCompositor && e.args[2] === 6)).toBe(
      true,
    )
    expect(globals.some((e) => e.args[1] === InterfaceName.XdgWmBase && e.args[2] === 6)).toBe(true)
    expect(initEvents.some((e) => e.objectId === 3 && e.opcode === WlCallbackEvent.Done)).toBe(true)
    expect(
      initEvents.some(
        (e) => e.objectId === 1 && e.opcode === WlDisplayEvent.DeleteId && e.args[0] === 3,
      ),
    ).toBe(true)

    // 2. Bind compositor (10), shm (11), xdg_wm_base (12)
    feedAll(conn, [
      bindReq(client, 1, InterfaceName.WlCompositor, 6, 10),
      bindReq(client, 3, InterfaceName.WlShm, 1, 11),
      bindReq(client, 4, InterfaceName.XdgWmBase, 6, 12),
    ])
    const shmEvents = client.drainEvents()
    const formats = shmEvents
      .filter((e) => e.objectId === 11 && e.opcode === WlShmEvent.Format)
      .map((e) => e.args[0])
    expect(formats).toEqual([WlShmFormat.Argb8888, WlShmFormat.Xrgb8888])

    // 3. Create surface (20) -> xdg_surface (21) -> xdg_toplevel (22) -> initial bufferless commit
    client.ifaceById.set(20, InterfaceName.WlSurface)
    client.ifaceById.set(21, InterfaceName.XdgSurface)
    client.ifaceById.set(22, InterfaceName.XdgToplevel)
    feedAll(conn, [
      client.req(10, InterfaceName.WlCompositor, WlCompositorRequest.CreateSurface, [20]),
      client.req(12, InterfaceName.XdgWmBase, XdgWmBaseRequest.GetXdgSurface, [21, 20]),
      client.req(21, InterfaceName.XdgSurface, XdgSurfaceRequest.GetToplevel, [22]),
      client.req(22, InterfaceName.XdgToplevel, XdgToplevelRequest.SetTitle, ['simple-shm']),
      client.req(22, InterfaceName.XdgToplevel, XdgToplevelRequest.SetAppId, ['weston.simple-shm']),
      client.req(20, InterfaceName.WlSurface, WlSurfaceRequest.Commit, []),
    ])
    const cfgEvents = client.drainEvents()
    const topCfg = cfgEvents.find(
      (e) => e.objectId === 22 && e.opcode === XdgToplevelEvent.Configure,
    )
    const surfCfg = cfgEvents.find(
      (e) => e.objectId === 21 && e.opcode === XdgSurfaceEvent.Configure,
    )
    expect(topCfg).toBeDefined()
    expect(surfCfg).toBeDefined()
    const configureSerial = surfCfg!.args[0] as number

    // 4. Ack configure, create shm_pool (30, fd=501) -> buffer (31) -> destroy pool early -> attach/damage/frame/commit
    client.ifaceById.set(30, InterfaceName.WlShmPool)
    client.ifaceById.set(31, InterfaceName.WlBuffer)
    client.ifaceById.set(32, InterfaceName.WlCallback)
    const stride = 250 * 4
    const poolBytes = stride * 250
    feedAll(conn, [
      client.req(21, InterfaceName.XdgSurface, XdgSurfaceRequest.AckConfigure, [configureSerial]),
      client.req(11, InterfaceName.WlShm, WlShmRequest.CreatePool, [30, 501, poolBytes]),
      client.req(30, InterfaceName.WlShmPool, WlShmPoolRequest.CreateBuffer, [
        31,
        0,
        250,
        250,
        stride,
        WlShmFormat.Xrgb8888,
      ]),
      client.req(30, InterfaceName.WlShmPool, WlShmPoolRequest.Destroy, []),
      client.req(20, InterfaceName.WlSurface, WlSurfaceRequest.Attach, [31, 0, 0]),
      client.req(20, InterfaceName.WlSurface, WlSurfaceRequest.DamageBuffer, [0, 0, 250, 250]),
      client.req(20, InterfaceName.WlSurface, WlSurfaceRequest.Frame, [32]),
      client.req(20, InterfaceName.WlSurface, WlSurfaceRequest.Commit, []),
    ])
    // Pool FD must stay open while buffer 31 is alive and committed!
    expect(h.closedFds).toEqual([])
    const lastCommit = h.commits[h.commits.length - 1]!
    expect(lastCommit.buffer).toEqual({
      bufferId: 31,
      fdHandle: 501,
      offset: 0,
      width: 250,
      height: 250,
      stride,
      format: WlShmFormat.Xrgb8888,
    })
    expect(lastCommit.bufferDamage).toEqual([{ x: 0, y: 0, width: 250, height: 250 }])
    expect(lastCommit.hasFrameCallbacks).toBe(true)

    // 5. Frame tick delivers wl_callback.done(16) + delete_id(32)
    client.drainEvents()
    expect(h.server.tickFrame(16)).toBe(1)
    const frameEvents = client.drainEvents()
    expect(
      frameEvents.some(
        (e) => e.objectId === 32 && e.opcode === WlCallbackEvent.Done && e.args[0] === 16,
      ),
    ).toBe(true)
    expect(
      frameEvents.some(
        (e) => e.objectId === 1 && e.opcode === WlDisplayEvent.DeleteId && e.args[0] === 32,
      ),
    ).toBe(true)

    // 6. Second buffer commit releases buffer 31; destroying buffer 31 closes FD 501!
    client.ifaceById.set(33, InterfaceName.WlShmPool)
    client.ifaceById.set(34, InterfaceName.WlBuffer)
    feedAll(conn, [
      client.req(11, InterfaceName.WlShm, WlShmRequest.CreatePool, [33, 502, poolBytes]),
      client.req(33, InterfaceName.WlShmPool, WlShmPoolRequest.CreateBuffer, [
        34,
        0,
        250,
        250,
        stride,
        WlShmFormat.Xrgb8888,
      ]),
      client.req(20, InterfaceName.WlSurface, WlSurfaceRequest.Attach, [34, 0, 0]),
      client.req(20, InterfaceName.WlSurface, WlSurfaceRequest.Commit, []),
    ])
    const releaseEvents = client.drainEvents()
    expect(releaseEvents.some((e) => e.objectId === 31 && e.opcode === WlBufferEvent.Release)).toBe(
      true,
    )
    expect(h.closedFds).toEqual([])

    feedAll(conn, [client.req(31, InterfaceName.WlBuffer, WlBufferRequest.Destroy, [])])
    expect(h.closedFds).toEqual([501])

    // 7. Explicit null attach unmaps toplevel
    feedAll(conn, [
      client.req(20, InterfaceName.WlSurface, WlSurfaceRequest.Attach, [0, 0, 0]),
      client.req(20, InterfaceName.WlSurface, WlSurfaceRequest.Commit, []),
    ])
    expect(h.unmappedToplevels).toEqual([22])

    // 8. Server dispose closes all remaining FDs
    h.server.dispose()
    expect(h.closedFds).toEqual([501, 502])
    expect(client.closed).toBe(true)
  })

  test('rejects unconfigured buffer attach and isolates offender from sibling clients', () => {
    const h = createHarness()
    const bad = new MockClient()
    const good = new MockClient()
    const badConn = h.server.accept(bad.transport)
    const goodConn = h.server.accept(good.transport)

    bad.ifaceById.set(2, InterfaceName.WlRegistry)
    bad.ifaceById.set(20, InterfaceName.WlSurface)
    bad.ifaceById.set(21, InterfaceName.XdgSurface)
    bad.ifaceById.set(22, InterfaceName.XdgToplevel)
    bad.ifaceById.set(30, InterfaceName.WlShmPool)
    bad.ifaceById.set(31, InterfaceName.WlBuffer)

    feedAll(badConn, [
      bad.req(1, InterfaceName.WlDisplay, WlDisplayRequest.GetRegistry, [2]),
      bindReq(bad, 1, InterfaceName.WlCompositor, 6, 10),
      bindReq(bad, 3, InterfaceName.WlShm, 1, 11),
      bindReq(bad, 4, InterfaceName.XdgWmBase, 6, 12),
      bad.req(10, InterfaceName.WlCompositor, WlCompositorRequest.CreateSurface, [20]),
      bad.req(12, InterfaceName.XdgWmBase, XdgWmBaseRequest.GetXdgSurface, [21, 20]),
      bad.req(21, InterfaceName.XdgSurface, XdgSurfaceRequest.GetToplevel, [22]),
      bad.req(11, InterfaceName.WlShm, WlShmRequest.CreatePool, [30, 601, 4096]),
      bad.req(30, InterfaceName.WlShmPool, WlShmPoolRequest.CreateBuffer, [
        31,
        0,
        16,
        16,
        64,
        WlShmFormat.Argb8888,
      ]),
      // Commit buffer WITHOUT initial configure/ack!
      bad.req(20, InterfaceName.WlSurface, WlSurfaceRequest.Attach, [31, 0, 0]),
      bad.req(20, InterfaceName.WlSurface, WlSurfaceRequest.Commit, []),
    ])

    const errEvent = bad
      .drainEvents()
      .find((e) => e.objectId === 1 && e.opcode === WlDisplayEvent.Error)
    expect(errEvent).toBeDefined()
    expect(errEvent!.args[0]).toBe(21)
    expect(errEvent!.args[1]).toBe(XdgSurfaceError.UnconfiguredBuffer)
    expect(badConn.dead).toBe(true)
    expect(h.closedFds).toEqual([601])

    // Sibling client stays alive and healthy
    good.ifaceById.set(3, InterfaceName.WlCallback)
    feedAll(goodConn, [good.req(1, InterfaceName.WlDisplay, WlDisplayRequest.Sync, [3])])
    expect(goodConn.dead).toBe(false)
    expect(
      good.drainEvents().some((e) => e.objectId === 3 && e.opcode === WlCallbackEvent.Done),
    ).toBe(true)
    h.server.dispose()
  })

  test('caches synchronized subsurface commits until parent commits, applies desync immediately', () => {
    const h = createHarness()
    const client = new MockClient()
    const conn = h.server.accept(client.transport)

    feedAll(conn, [
      client.req(1, InterfaceName.WlDisplay, WlDisplayRequest.GetRegistry, [2]),
      bindReq(client, 1, InterfaceName.WlCompositor, 6, 10),
      bindReq(client, 2, InterfaceName.WlSubcompositor, 1, 11),
      client.req(10, InterfaceName.WlCompositor, WlCompositorRequest.CreateSurface, [20]),
      client.req(10, InterfaceName.WlCompositor, WlCompositorRequest.CreateSurface, [21]),
      client.req(
        11,
        InterfaceName.WlSubcompositor,
        WlSubcompositorRequest.GetSubsurface,
        [22, 21, 20],
      ),
      client.req(22, InterfaceName.WlSubsurface, WlSubsurfaceRequest.SetPosition, [12, 24]),
      client.req(21, InterfaceName.WlSurface, WlSurfaceRequest.Damage, [0, 0, 50, 50]),
      client.req(21, InterfaceName.WlSurface, WlSurfaceRequest.Commit, []),
    ])
    // Synchronized child commit must be cached (0 emitted commits so far).
    expect(h.commits.length).toBe(0)

    // Committing parent applies parent + cached child together with pending position.
    feedAll(conn, [client.req(20, InterfaceName.WlSurface, WlSurfaceRequest.Commit, [])])
    expect(h.commits.length).toBe(2)
    expect(h.commits[0]!.surfaceId).toBe(20)
    expect(h.commits[0]!.subsurfacesAbove).toEqual([
      {
        surfaceId: 21,
        incarnation: h.commits[1]!.surfaceIncarnation,
        x: 12,
        y: 24,
        synchronized: true,
      },
    ])
    expect(h.commits[1]!.surfaceId).toBe(21)
    expect(h.commits[1]!.surfaceDamage).toEqual([{ x: 0, y: 0, width: 50, height: 50 }])

    // Switch child to desync: child commits immediately without waiting for parent.
    feedAll(conn, [
      client.req(22, InterfaceName.WlSubsurface, WlSubsurfaceRequest.SetDesync, []),
      client.req(21, InterfaceName.WlSurface, WlSurfaceRequest.Commit, []),
    ])
    expect(h.commits.length).toBe(3)
    expect(h.commits[2]!.surfaceId).toBe(21)
    h.server.dispose()
  })

  test('enforces xdg_positioner constraints, topmost popup destruction, and ping/pong', () => {
    const constrained = computePopupGeometry(
      {
        id: 1,
        width: 200,
        height: 150,
        anchorX: 1200,
        anchorY: 650,
        anchorWidth: 20,
        anchorHeight: 20,
        anchor: XdgPositionerAnchor.BottomRight,
        gravity: XdgPositionerGravity.BottomRight,
        constraintAdjustment:
          XdgPositionerConstraintAdjustment.SlideX | XdgPositionerConstraintAdjustment.SlideY,
        offsetX: 0,
        offsetY: 0,
        reactive: false,
      },
      0,
      0,
      { x: 0, y: 0, width: 1280, height: 720 },
    )
    expect(constrained).toEqual({ x: 1080, y: 570, width: 200, height: 150 })

    const h = createHarness()
    const client = new MockClient()
    const conn = h.server.accept(client.transport)
    client.ifaceById.set(2, InterfaceName.WlRegistry)
    client.ifaceById.set(20, InterfaceName.WlSurface)
    client.ifaceById.set(21, InterfaceName.XdgSurface)
    client.ifaceById.set(22, InterfaceName.XdgToplevel)
    client.ifaceById.set(40, InterfaceName.WlSurface)
    client.ifaceById.set(41, InterfaceName.XdgSurface)
    client.ifaceById.set(42, InterfaceName.XdgPopup)
    client.ifaceById.set(50, InterfaceName.WlSurface)
    client.ifaceById.set(51, InterfaceName.XdgSurface)
    client.ifaceById.set(52, InterfaceName.XdgPopup)

    feedAll(conn, [
      client.req(1, InterfaceName.WlDisplay, WlDisplayRequest.GetRegistry, [2]),
      bindReq(client, 1, InterfaceName.WlCompositor, 6, 10),
      bindReq(client, 4, InterfaceName.XdgWmBase, 6, 12),
      bindReq(client, 6, InterfaceName.WlSeat, 7, 13),
      client.req(10, InterfaceName.WlCompositor, WlCompositorRequest.CreateSurface, [20]),
      client.req(12, InterfaceName.XdgWmBase, XdgWmBaseRequest.GetXdgSurface, [21, 20]),
      client.req(21, InterfaceName.XdgSurface, XdgSurfaceRequest.GetToplevel, [22]),
      client.req(12, InterfaceName.XdgWmBase, XdgWmBaseRequest.CreatePositioner, [30]),
      client.req(30, InterfaceName.XdgPositioner, XdgPositionerRequest.SetSize, [100, 80]),
      client.req(
        30,
        InterfaceName.XdgPositioner,
        XdgPositionerRequest.SetAnchorRect,
        [10, 10, 10, 10],
      ),
      client.req(10, InterfaceName.WlCompositor, WlCompositorRequest.CreateSurface, [40]),
      client.req(12, InterfaceName.XdgWmBase, XdgWmBaseRequest.GetXdgSurface, [41, 40]),
      client.req(41, InterfaceName.XdgSurface, XdgSurfaceRequest.GetPopup, [42, 21, 30]),
      client.req(10, InterfaceName.WlCompositor, WlCompositorRequest.CreateSurface, [50]),
      client.req(12, InterfaceName.XdgWmBase, XdgWmBaseRequest.GetXdgSurface, [51, 50]),
      client.req(51, InterfaceName.XdgSurface, XdgSurfaceRequest.GetPopup, [52, 41, 30]),
    ])
    client.drainEvents()

    // Ping/pong works independently of paint
    const wmBaseObj = conn.objects.get(12)!
    const pingSerial = conn.sendPing(wmBaseObj.data as never)
    const pingEv = client
      .drainEvents()
      .find((e) => e.objectId === 12 && e.opcode === XdgWmBaseEvent.Ping)
    expect(pingEv?.args[0]).toBe(pingSerial)
    feedAll(conn, [client.req(12, InterfaceName.XdgWmBase, XdgWmBaseRequest.Pong, [pingSerial])])

    // Invalid grab serial dismisses topmost popup (52) with popup_done
    feedAll(conn, [client.req(52, InterfaceName.XdgPopup, XdgPopupRequest.Grab, [13, 999999])])
    expect(
      client.drainEvents().some((e) => e.objectId === 52 && e.opcode === XdgPopupEvent.PopupDone),
    ).toBe(true)

    // Re-stack a second popup (62) above 42 and try destroying bottom popup (42) first -> protocol error
    client.ifaceById.set(60, InterfaceName.WlSurface)
    client.ifaceById.set(61, InterfaceName.XdgSurface)
    client.ifaceById.set(62, InterfaceName.XdgPopup)
    feedAll(conn, [
      client.req(10, InterfaceName.WlCompositor, WlCompositorRequest.CreateSurface, [60]),
      client.req(12, InterfaceName.XdgWmBase, XdgWmBaseRequest.GetXdgSurface, [61, 60]),
      client.req(61, InterfaceName.XdgSurface, XdgSurfaceRequest.GetPopup, [62, 41, 30]),
      client.req(42, InterfaceName.XdgPopup, XdgPopupRequest.Destroy, []),
    ])
    const err = client
      .drainEvents()
      .find((e) => e.objectId === 1 && e.opcode === WlDisplayEvent.Error)
    expect(err?.args[1]).toBe(XdgWmBaseError.NotTheTopmostPopup)
    h.server.dispose()
  })

  test('validates cursor serials, shm shrink, and data-device selection pipe forwarding', () => {
    const h = createHarness()
    const client = new MockClient()
    const conn = h.server.accept(client.transport)
    client.ifaceById.set(2, InterfaceName.WlRegistry)
    client.ifaceById.set(14, InterfaceName.WlPointer)
    client.ifaceById.set(16, InterfaceName.WlDataDevice)
    client.ifaceById.set(17, InterfaceName.WlDataSource)

    feedAll(conn, [
      client.req(1, InterfaceName.WlDisplay, WlDisplayRequest.GetRegistry, [2]),
      bindReq(client, 1, InterfaceName.WlCompositor, 6, 10),
      bindReq(client, 6, InterfaceName.WlSeat, 7, 13),
      bindReq(client, 7, InterfaceName.WlDataDeviceManager, 3, 15),
      client.req(13, InterfaceName.WlSeat, WlSeatRequest.GetPointer, [14]),
      client.req(
        15,
        InterfaceName.WlDataDeviceManager,
        WlDataDeviceManagerRequest.GetDataDevice,
        [16, 13],
      ),
      client.req(10, InterfaceName.WlCompositor, WlCompositorRequest.CreateSurface, [20]),
      client.req(10, InterfaceName.WlCompositor, WlCompositorRequest.CreateSurface, [21]),
    ])
    client.drainEvents()

    // Pointer enter -> valid serial accepted, stale serial ignored
    const enterSerial = conn.sendPointerEnter(20, 10, 20)
    client.drainEvents()
    feedAll(conn, [
      client.req(14, InterfaceName.WlPointer, WlPointerRequest.SetCursor, [
        enterSerial + 99,
        21,
        1,
        2,
      ]),
      client.req(14, InterfaceName.WlPointer, WlPointerRequest.SetCursor, [enterSerial, 21, 3, 4]),
    ])
    expect(h.cursors.length).toBe(1)
    expect(h.cursors[0]!.surfaceId).toBe(21)
    expect(h.cursors[0]!.hotspotX).toBe(3)
    expect(h.cursors[0]!.hotspotY).toBe(4)

    // Data source + selection offer + receive pipe FD forwarding
    feedAll(conn, [
      client.req(
        15,
        InterfaceName.WlDataDeviceManager,
        WlDataDeviceManagerRequest.CreateDataSource,
        [17],
      ),
      client.req(17, InterfaceName.WlDataSource, WlDataSourceRequest.Offer, [
        'text/plain;charset=utf-8',
      ]),
      client.req(16, InterfaceName.WlDataDevice, WlDataDeviceRequest.SetSelection, [
        17,
        enterSerial,
      ]),
    ])
    expect(h.selections.length).toBe(1)
    expect(h.selections[0]!.mimeTypes).toEqual(['text/plain;charset=utf-8'])

    conn.publishSelectionOffer(conn.activeSelectionSource, ['text/plain;charset=utf-8'])
    const offerEvents = client.drainEvents()
    const offerEvent = offerEvents.find(
      (e) => e.objectId === 16 && e.opcode === WlDataDeviceEvent.DataOffer,
    )
    expect(offerEvent).toBeDefined()
    const offerId = offerEvent!.args[0] as number
    expect(offerId).toBeGreaterThanOrEqual(ObjectIdRange.ServerMin)
    expect(
      offerEvents.some(
        (e) =>
          e.objectId === offerId &&
          e.opcode === WlDataOfferEvent.Offer &&
          e.args[0] === 'text/plain;charset=utf-8',
      ),
    ).toBe(true)

    // Receiving forwards writable FD 888 to wl_data_source.send and closes server's copy immediately
    feedAll(conn, [
      client.req(offerId, InterfaceName.WlDataOffer, WlDataOfferRequest.Receive, [
        'text/plain;charset=utf-8',
        888,
      ]),
    ])
    const sendEvents = client.drainEvents()
    expect(
      sendEvents.some(
        (e) =>
          e.objectId === 17 &&
          e.opcode === WlDataSourceEvent.Send &&
          e.args[0] === 'text/plain;charset=utf-8' &&
          e.args[1] === 888,
      ),
    ).toBe(true)
    expect(h.closedFds).toEqual([888])

    // Verify shm pool shrink rejection on a fresh client
    const c2 = new MockClient()
    const conn2 = h.server.accept(c2.transport)
    c2.ifaceById.set(2, InterfaceName.WlRegistry)
    c2.ifaceById.set(30, InterfaceName.WlShmPool)
    feedAll(conn2, [
      c2.req(1, InterfaceName.WlDisplay, WlDisplayRequest.GetRegistry, [2]),
      bindReq(c2, 3, InterfaceName.WlShm, 1, 11),
      c2.req(11, InterfaceName.WlShm, WlShmRequest.CreatePool, [30, 901, 8192]),
      c2.req(30, InterfaceName.WlShmPool, WlShmPoolRequest.Resize, [4096]),
    ])
    const shrinkErr = c2
      .drainEvents()
      .find((e) => e.objectId === 1 && e.opcode === WlDisplayEvent.Error)
    expect(shrinkErr?.args[1]).toBe(WlShmError.InvalidStride)
    expect(h.closedFds).toContain(901)
    h.server.dispose()
  })

  test('rotates clients fairly under per-turn message budget', () => {
    const h = createHarness()
    const c1 = new MockClient()
    const c2 = new MockClient()
    const conn1 = h.server.accept(c1.transport)
    const conn2 = h.server.accept(c2.transport)

    for (let id = 10; id < 15; id++) {
      c1.ifaceById.set(id, InterfaceName.WlCallback)
      c2.ifaceById.set(id, InterfaceName.WlCallback)
      const m1 = c1.req(1, InterfaceName.WlDisplay, WlDisplayRequest.Sync, [id])
      const m2 = c2.req(1, InterfaceName.WlDisplay, WlDisplayRequest.Sync, [id])
      conn1.feed(m1.bytes)
      conn2.feed(m2.bytes)
    }

    // With budget 2 per client per turn, both clients make progress on turn 1.
    expect(h.server.dispatchTurn(2)).toBe(4)
    expect(c1.drainEvents().filter((e) => e.opcode === WlCallbackEvent.Done).length).toBe(2)
    expect(c2.drainEvents().filter((e) => e.opcode === WlCallbackEvent.Done).length).toBe(2)

    expect(h.server.dispatchTurn(2)).toBe(4)
    expect(h.server.dispatchTurn(2)).toBe(2)
    expect(c1.drainEvents().filter((e) => e.opcode === WlCallbackEvent.Done).length).toBe(3)
    expect(c2.drainEvents().filter((e) => e.opcode === WlCallbackEvent.Done).length).toBe(3)
    expect(WlDisplayError.InvalidObject).toBe(0)
    h.server.dispose()
  })
})
