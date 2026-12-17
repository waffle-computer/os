import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  InterfaceName,
  WaffleWebgpuManagerV1Request,
  WlBufferEvent,
  WlCompositorRequest,
  WlPointerEvent,
  WlPointerRequest,
  WlSeatRequest,
  WlShmFormat,
  WlShmPoolRequest,
  WlShmRequest,
  WlSubcompositorRequest,
  WlSubsurfaceRequest,
  WlSurfaceRequest,
  WorkerInType,
  WorkerOutType,
  XdgPositionerRequest,
  XdgSurfaceEvent,
  XdgSurfaceRequest,
  XdgToplevelRequest,
  XdgWmBaseRequest,
  type SurfaceCommitPayload,
} from '../../../src/compositor/index'
import { SurfaceTurns } from '../../../src/compositor/surface-turns'
import { bindWaylandGlobal, buildCoreGlobalsBatch, encodeWaylandReq } from '../../wayland-helpers'
import { commitOrder, createReadGate } from './worker-harness'

const CLIENT = 1
const Id = {
  Compositor: 3,
  Shm: 4,
  WmBase: 5,
  Subcompositor: 6,
  Seat: 7,
  Pointer: 8,
  GpuManager: 9,
  Parent: 10,
  Child: 11,
  Grandchild: 12,
  ParentXdg: 13,
  ParentRole: 14,
  ChildXdg: 15,
  ChildRole: 16,
  Positioner: 17,
  ChildSub: 18,
  GrandchildSub: 19,
  Pool: 20,
  WideBuffer: 21,
  SmallBuffer: 22,
  ChildGpu: 23,
} as const
const WIDE = 16
const SMALL = 8
const NO_BUFFER = 0

const compositor = (opcode: number, args: number[]) =>
  encodeWaylandReq(Id.Compositor, InterfaceName.WlCompositor, opcode, args)
const surface = (id: number, opcode: number, args: number[] = []) =>
  encodeWaylandReq(id, InterfaceName.WlSurface, opcode, args)
const subsurface = (id: number, opcode: number, args: number[] = []) =>
  encodeWaylandReq(id, InterfaceName.WlSubsurface, opcode, args)
const wmBase = (opcode: number, args: number[]) =>
  encodeWaylandReq(Id.WmBase, InterfaceName.XdgWmBase, opcode, args)
const commit = (id: number) => surface(id, WlSurfaceRequest.Commit)
const draw = (id: number, buffer: number) => [
  surface(id, WlSurfaceRequest.Attach, [buffer, 0, 0]),
  surface(id, WlSurfaceRequest.DamageBuffer, [0, 0, WIDE, WIDE]),
  commit(id),
]
const makeSubsurface = (id: number, child: number, parent: number) =>
  encodeWaylandReq(
    Id.Subcompositor,
    InterfaceName.WlSubcompositor,
    WlSubcompositorRequest.GetSubsurface,
    [id, child, parent],
  )
const createBuffer = (id: number, size: number) =>
  encodeWaylandReq(Id.Pool, InterfaceName.WlShmPool, WlShmPoolRequest.CreateBuffer, [
    id,
    0,
    size,
    size,
    size * 4,
    WlShmFormat.Argb8888,
  ])

/** Globals, the three surfaces, and one buffer of each width. */
const setup = [
  buildCoreGlobalsBatch(),
  bindWaylandGlobal(2, InterfaceName.WlSubcompositor, 1, Id.Subcompositor),
  bindWaylandGlobal(4, InterfaceName.XdgWmBase, 6, Id.WmBase),
  bindWaylandGlobal(6, InterfaceName.WlSeat, 7, Id.Seat),
  compositor(WlCompositorRequest.CreateSurface, [Id.Parent]),
  compositor(WlCompositorRequest.CreateSurface, [Id.Child]),
  compositor(WlCompositorRequest.CreateSurface, [Id.Grandchild]),
  encodeWaylandReq(Id.Shm, InterfaceName.WlShm, WlShmRequest.CreatePool, [
    Id.Pool,
    0,
    WIDE * WIDE * 4,
  ]),
  createBuffer(Id.WideBuffer, WIDE),
  createBuffer(Id.SmallBuffer, SMALL),
]

let gate: ReturnType<typeof createReadGate>

beforeEach(() => {
  gate = createReadGate(true)
  gate.connect(CLIENT)
})

afterEach(() => gate.dispose())

const commitsArrive = (count: number) =>
  gate.waitFor(() => commitOrder(gate.emitted).length >= count, `${count} commits`)

describe('commits and unmaps of one window', () => {
  const tree = [
    makeSubsurface(Id.ChildSub, Id.Child, Id.Parent),
    ...draw(Id.Child, Id.SmallBuffer),
    ...draw(Id.Parent, Id.WideBuffer),
  ]
  const unmapChild = [
    subsurface(Id.ChildSub, WlSubsurfaceRequest.SetDesync),
    surface(Id.Child, WlSurfaceRequest.Attach, [NO_BUFFER, 0, 0]),
    commit(Id.Child),
  ]
  const treeThenUnmap = [['10', '11'], ['11 unmapped']]

  test('a subsurface unmap follows the window commit that is still being read', async () => {
    gate.hold(WIDE)
    await gate.send(CLIENT, setup.concat(tree))
    await gate.reading()
    await gate.send(CLIENT, unmapChild)
    gate.release()
    await commitsArrive(2)
    expect(commitOrder(gate.emitted)).toEqual(treeThenUnmap)
  })

  test('a subsurface unmap sent together with the window commit stays its own commit', async () => {
    await gate.send(CLIENT, setup.concat(tree, unmapChild))
    await commitsArrive(2)
    expect(commitOrder(gate.emitted)).toEqual(treeThenUnmap)
  })

  test('two window commits sent together each carry their own subsurface state', async () => {
    const clearChild = [
      surface(Id.Child, WlSurfaceRequest.Attach, [NO_BUFFER, 0, 0]),
      commit(Id.Child),
      ...draw(Id.Parent, Id.WideBuffer),
    ]
    await gate.send(CLIENT, setup.concat(tree, clearChild))
    await commitsArrive(2)
    expect(commitOrder(gate.emitted)).toEqual([
      ['10', '11'],
      ['10', '11 unmapped'],
    ])
  })

  test('a window commit carries every synchronized level below it', async () => {
    const nested = [
      makeSubsurface(Id.GrandchildSub, Id.Grandchild, Id.Child),
      ...draw(Id.Grandchild, Id.SmallBuffer),
    ]
    await gate.send(CLIENT, setup.concat(nested, tree))
    await commitsArrive(1)
    expect(commitOrder(gate.emitted)).toEqual([['10', '11', '12']])
  })

  test('a window commit follows the earlier frame of a subsurface it updates', async () => {
    gate.hold(WIDE)
    await gate.send(
      CLIENT,
      setup.concat(
        makeSubsurface(Id.ChildSub, Id.Child, Id.Parent),
        ...draw(Id.Parent, Id.SmallBuffer),
        subsurface(Id.ChildSub, WlSubsurfaceRequest.SetDesync),
        ...draw(Id.Child, Id.WideBuffer),
      ),
    )
    await gate.reading()
    await gate.send(CLIENT, [
      subsurface(Id.ChildSub, WlSubsurfaceRequest.SetSync),
      surface(Id.Child, WlSurfaceRequest.Attach, [NO_BUFFER, 0, 0]),
      commit(Id.Child),
      ...draw(Id.Parent, Id.SmallBuffer),
    ])
    gate.release()
    await commitsArrive(3)
    expect(commitOrder(gate.emitted)).toEqual([['10'], ['11'], ['10', '11 unmapped']])
  })

  test('a new subsurface follows the window commit that places it', async () => {
    gate.hold(WIDE)
    await gate.send(
      CLIENT,
      setup.concat(
        makeSubsurface(Id.ChildSub, Id.Child, Id.Parent),
        subsurface(Id.ChildSub, WlSubsurfaceRequest.SetDesync),
        ...draw(Id.Parent, Id.WideBuffer),
        ...draw(Id.Child, Id.SmallBuffer),
      ),
    )
    await gate.reading()
    gate.release()
    await commitsArrive(2)
    expect(commitOrder(gate.emitted)).toEqual([['10'], ['11']])
  })

  test('a subsurface GPU binding follows the window commit that places it', async () => {
    gate.hold(WIDE)
    await gate.send(
      CLIENT,
      setup.concat(
        bindWaylandGlobal(12, InterfaceName.WaffleWebgpuManagerV1, 1, Id.GpuManager),
        makeSubsurface(Id.ChildSub, Id.Child, Id.Parent),
        ...draw(Id.Parent, Id.WideBuffer),
      ),
    )
    await gate.reading()
    gate.push(CLIENT, [
      encodeWaylandReq(
        Id.GpuManager,
        InterfaceName.WaffleWebgpuManagerV1,
        WaffleWebgpuManagerV1Request.GetSurface,
        [Id.ChildGpu, Id.Child],
      ),
    ])
    const isBind = (m: { type: string }) => m.type === WorkerOutType.GpuBind
    gate.release()
    await gate.waitFor(() => gate.emitted.some(isBind), 'the GPU binding')
    const placed = gate.emitted.findIndex((m) => m.type === WorkerOutType.SurfaceCommit)
    expect(placed).toBeGreaterThanOrEqual(0)
    expect(gate.emitted.findIndex(isBind)).toBeGreaterThan(placed)
  })

  test('a buffer replaced in the same chunk is released once, after its pixels are read', async () => {
    const releases = () =>
      gate
        .events(CLIENT)
        .filter((e) => e.objectId === Id.SmallBuffer && e.opcode === WlBufferEvent.Release)
    gate.hold(SMALL)
    await gate.send(CLIENT, setup.concat(tree, unmapChild))
    await gate.reading()
    expect(releases()).toHaveLength(0)
    gate.release()
    await commitsArrive(2)
    await gate.send(CLIENT, [])
    expect(releases()).toHaveLength(1)
  })
})

describe('independent surfaces', () => {
  test('a subsurface and other surfaces do not wait for a window that is still being read', async () => {
    await gate.send(
      CLIENT,
      setup.concat(
        makeSubsurface(Id.ChildSub, Id.Child, Id.Parent),
        subsurface(Id.ChildSub, WlSubsurfaceRequest.SetDesync),
        ...draw(Id.Parent, Id.SmallBuffer),
      ),
    )
    await commitsArrive(1)
    gate.hold(WIDE)
    await gate.send(CLIENT, draw(Id.Parent, Id.WideBuffer))
    await gate.reading()
    const others = draw(Id.Child, Id.SmallBuffer).concat(draw(Id.Grandchild, Id.SmallBuffer))
    await gate.send(CLIENT, others)
    await commitsArrive(3)
    expect(commitOrder(gate.emitted)).toEqual([['10'], ['11'], ['12']])
    gate.release()
    await commitsArrive(4)
    expect(commitOrder(gate.emitted).at(-1)).toEqual(['10'])
  })

  test('a client does not wait for another client', async () => {
    const other = 2
    gate.connect(other)
    gate.hold(WIDE)
    await gate.send(CLIENT, setup.concat(draw(Id.Parent, Id.WideBuffer)))
    await gate.reading()
    await gate.send(other, setup.concat(draw(Id.Child, Id.SmallBuffer)))
    await commitsArrive(1)
    expect(commitOrder(gate.emitted)).toEqual([['11']])
  })
})

describe('a window or popup reopened while its last frame is still being read', () => {
  async function ackConfigure(xdgId: number): Promise<void> {
    const configures = () =>
      gate
        .events(CLIENT)
        .filter((e) => e.objectId === xdgId && e.opcode === XdgSurfaceEvent.Configure)
    await gate.waitFor(() => configures().length > 0, 'a configure')
    const serial = configures().at(-1)!.firstArg
    await gate.send(CLIENT, [
      encodeWaylandReq(xdgId, InterfaceName.XdgSurface, XdgSurfaceRequest.AckConfigure, [serial]),
    ])
  }

  const openWindow = [
    wmBase(XdgWmBaseRequest.GetXdgSurface, [Id.ParentXdg, Id.Parent]),
    encodeWaylandReq(Id.ParentXdg, InterfaceName.XdgSurface, XdgSurfaceRequest.GetToplevel, [
      Id.ParentRole,
    ]),
    commit(Id.Parent),
  ]

  /** Draws, unmaps and reopens the surface, then returns the surfaces of the late frames. */
  async function reopenDuringRead(
    id: number,
    beforeReopen: readonly Uint8Array[] = [],
  ): Promise<SurfaceCommitPayload[]> {
    gate.hold(WIDE)
    await gate.send(CLIENT, draw(id, Id.WideBuffer))
    await gate.reading()
    const unmap = surface(id, WlSurfaceRequest.Attach, [NO_BUFFER, 0, 0])
    await gate.send(CLIENT, [unmap, commit(id), ...beforeReopen, commit(id)])
    const reopenedAt = gate.emitted.length
    gate.release()
    const late = () =>
      gate.emitted
        .slice(reopenedAt)
        .flatMap((m) => (m.type === WorkerOutType.SurfaceCommit ? [m.payload] : []))
        .filter((payload) => payload.surfaceId === id)
    await gate.waitFor(() => late().length >= 2, 'the frame and the unmap')
    return late().filter((payload) => !payload.unmapped)
  }

  test('the late frame cannot map the new window', async () => {
    await gate.send(CLIENT, setup.concat(openWindow))
    await ackConfigure(Id.ParentXdg)
    const maximize = encodeWaylandReq(
      Id.ParentRole,
      InterfaceName.XdgToplevel,
      XdgToplevelRequest.SetMaximized,
    )
    const late = await reopenDuringRead(Id.Parent, [maximize])
    const windows = gate.emitted.flatMap((m) =>
      m.type === WorkerOutType.ToplevelRegistered ? [m.registration] : [],
    )
    expect(windows).toHaveLength(2)
    expect(windows[1]!.requested.maximized).toBe(true)
    expect(late).toHaveLength(1)
    expect(late[0]!.surfaceIncarnation).toBe(windows[0]!.surfaceIncarnation)
    expect(windows[1]!.surfaceIncarnation).not.toBe(windows[0]!.surfaceIncarnation)

    await ackConfigure(Id.ParentXdg)
    const before = gate.emitted.length
    await gate.send(CLIENT, draw(Id.Parent, Id.SmallBuffer))
    await gate.waitFor(() => gate.emitted.length > before, 'the new window to draw')
    const last = gate.emitted.at(-1)!
    if (last.type !== WorkerOutType.SurfaceCommit) throw new Error(`unexpected ${last.type}`)
    expect(last.payload.surfaceIncarnation).toBe(windows[1]!.surfaceIncarnation)
    expect(last.payload.fullFrame).toBe(true)
  })

  test('the late frame cannot map the new popup', async () => {
    const positioner = (opcode: number, args: number[]) =>
      encodeWaylandReq(Id.Positioner, InterfaceName.XdgPositioner, opcode, args)
    await gate.send(
      CLIENT,
      setup.concat(
        openWindow,
        wmBase(XdgWmBaseRequest.CreatePositioner, [Id.Positioner]),
        positioner(XdgPositionerRequest.SetSize, [WIDE, WIDE]),
        positioner(XdgPositionerRequest.SetAnchorRect, [0, 0, 1, 1]),
        wmBase(XdgWmBaseRequest.GetXdgSurface, [Id.ChildXdg, Id.Child]),
        encodeWaylandReq(Id.ChildXdg, InterfaceName.XdgSurface, XdgSurfaceRequest.GetPopup, [
          Id.ChildRole,
          Id.ParentXdg,
          Id.Positioner,
        ]),
        commit(Id.Child),
      ),
    )
    await ackConfigure(Id.ChildXdg)
    const late = await reopenDuringRead(Id.Child)
    const popups = gate.emitted.flatMap((m) =>
      m.type === WorkerOutType.PopupRegistered ? [m.snapshot] : [],
    )
    expect(popups).toHaveLength(2)
    expect(late).toHaveLength(1)
    expect(late[0]!.surfaceIncarnation).toBe(popups[0]!.surfaceIncarnation)
    expect(popups[1]!.surfaceIncarnation).not.toBe(popups[0]!.surfaceIncarnation)
  })
})

test('hiding the cursor follows the cursor image that is still being read', async () => {
  const getPointer = encodeWaylandReq(Id.Seat, InterfaceName.WlSeat, WlSeatRequest.GetPointer, [
    Id.Pointer,
  ])
  await gate.send(CLIENT, setup.concat(getPointer, draw(Id.Parent, Id.SmallBuffer)))
  gate.session.handleMessage({
    type: WorkerInType.PointerEnter,
    connectionGen: 1,
    surfaceId: Id.Parent,
    x: 0,
    y: 0,
  })
  const entered = () =>
    gate.events(CLIENT).find((e) => e.objectId === Id.Pointer && e.opcode === WlPointerEvent.Enter)
  await gate.waitFor(() => entered() !== undefined, 'pointer focus')
  const serial = entered()!.firstArg
  const setCursor = (id: number) =>
    encodeWaylandReq(Id.Pointer, InterfaceName.WlPointer, WlPointerRequest.SetCursor, [
      serial,
      id,
      0,
      0,
    ])
  const cursors = () =>
    gate.emitted.flatMap((m) => (m.type === WorkerOutType.CursorUpdated ? [m.cursor.hidden] : []))
  gate.hold(WIDE)
  await gate.send(CLIENT, [setCursor(Id.Child), ...draw(Id.Child, Id.WideBuffer)])
  await gate.reading()
  await gate.send(CLIENT, [setCursor(NO_BUFFER)])
  gate.release()
  await gate.waitFor(() => cursors().length >= 2, 'both cursor updates')
  expect(cursors()).toEqual([false, true])
})

test('work that fails does not hold up what follows it', async () => {
  const turns = new SurfaceTurns()
  const ran: string[] = []
  const last = Promise.withResolvers<void>()
  turns.run(['a', 'b'], async () => {
    throw new Error('read failed')
  })
  turns.run(['b'], async () => {
    ran.push('after the failure')
    last.resolve()
  })
  await last.promise
  expect(ran).toEqual(['after the failure'])
})
