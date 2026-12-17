import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  InterfaceName,
  WaffleWebgpuManagerV1Request,
  WaffleWebgpuSurfaceV1Request,
  WlBufferEvent,
  WlSubsurfaceRequest,
  WorkerOutType,
  XdgToplevelRequest,
  type SurfaceCommitPayload,
} from '../../../src/compositor/index'
import { SurfaceTurns } from '../../../src/compositor/surface-turns'
import { bindWaylandGlobal, encodeWaylandReq } from '../../wayland-helpers'
import {
  ackConfigure,
  CLIENT,
  commit,
  draw,
  GPU_MANAGER_GLOBAL,
  Id,
  makeSubsurface,
  openPopup,
  openWindow,
  setup,
  SMALL,
  subsurface,
  unmap,
  WIDE,
} from './worker-client'
import { commitOrder, createReadGate, type ReadGate } from './worker-harness'

let gate: ReadGate

beforeEach(() => {
  gate = createReadGate()
  gate.connect(CLIENT)
})

afterEach(() => gate.dispose())

const commitsArrive = (count: number) =>
  gate.waitFor(() => commitOrder(gate.emitted).length >= count, `${count} commits`)

/** Returns once the worker has sent everything it had queued before this. */
async function anotherClientDraws(): Promise<void> {
  const other = 2
  const before = commitOrder(gate.emitted).length
  gate.connect(other)
  await gate.send(other, setup.concat(draw(Id.Inner, Id.SmallBuffer)))
  await commitsArrive(before + 1)
}

describe('commits and unmaps of one window', () => {
  const tree = [
    makeSubsurface(Id.ChildSub, Id.Child, Id.Parent),
    ...draw(Id.Child, Id.SmallBuffer),
    ...draw(Id.Parent, Id.WideBuffer),
  ]
  const unmapChild = [subsurface(Id.ChildSub, WlSubsurfaceRequest.SetDesync), ...unmap(Id.Child)]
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
    const clearChild = [...unmap(Id.Child), ...draw(Id.Parent, Id.WideBuffer)]
    await gate.send(CLIENT, setup.concat(tree, clearChild))
    await commitsArrive(2)
    expect(commitOrder(gate.emitted)).toEqual([
      ['10', '11'],
      ['10', '11 unmapped'],
    ])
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
      ...unmap(Id.Child),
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

describe('a subsurface GPU binding behind a window commit that is still being read', () => {
  const bind = encodeWaylandReq(
    Id.GpuManager,
    InterfaceName.WaffleWebgpuManagerV1,
    WaffleWebgpuManagerV1Request.GetSurface,
    [Id.ChildGpu, Id.Child],
  )
  const unbind = encodeWaylandReq(
    Id.ChildGpu,
    InterfaceName.WaffleWebgpuSurfaceV1,
    WaffleWebgpuSurfaceV1Request.Destroy,
  )
  const types = () => gate.emitted.map((message) => message.type)

  beforeEach(async () => {
    gate.hold(WIDE)
    await gate.send(
      CLIENT,
      setup.concat(
        bindWaylandGlobal(
          GPU_MANAGER_GLOBAL,
          InterfaceName.WaffleWebgpuManagerV1,
          1,
          Id.GpuManager,
        ),
        makeSubsurface(Id.ChildSub, Id.Child, Id.Parent),
        ...draw(Id.Parent, Id.WideBuffer),
      ),
    )
    await gate.reading()
  })

  test('follows that commit, which places the subsurface', async () => {
    gate.push(CLIENT, [bind])
    gate.release()
    await gate.waitFor(() => types().includes(WorkerOutType.GpuBind), 'the GPU binding')
    expect(types().slice(-2)).toEqual([WorkerOutType.SurfaceCommit, WorkerOutType.GpuBind])
  })

  test('comes before its own removal', async () => {
    gate.push(CLIENT, [bind, unbind])
    // Another surface's commit goes out only after the worker handled the chunk before it.
    gate.push(CLIENT, draw(Id.Grandchild, Id.SmallBuffer))
    await commitsArrive(1)
    gate.release()
    await gate.waitFor(() => types().includes(WorkerOutType.GpuBind), 'the GPU binding')
    expect(types().slice(-3)).toEqual([
      WorkerOutType.SurfaceCommit,
      WorkerOutType.GpuBind,
      WorkerOutType.GpuUnbind,
    ])
  })

  test('is dropped when the client disconnects', async () => {
    gate.push(CLIENT, [bind])
    await gate.disconnect(CLIENT)
    gate.release()
    await anotherClientDraws()
    expect(types()).toContain(WorkerOutType.ClientDisconnected)
    expect(types()).not.toContain(WorkerOutType.GpuBind)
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
  /** Draws, unmaps and reopens the surface, then returns the surfaces of the late frames. */
  async function reopenDuringRead(
    id: number,
    beforeReopen: readonly Uint8Array[] = [],
  ): Promise<SurfaceCommitPayload[]> {
    gate.hold(WIDE)
    await gate.send(CLIENT, draw(id, Id.WideBuffer))
    await gate.reading()
    await gate.send(CLIENT, unmap(id).concat(beforeReopen, commit(id)))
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
    await ackConfigure(gate, Id.ParentXdg)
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

    await ackConfigure(gate, Id.ParentXdg)
    const before = gate.emitted.length
    await gate.send(CLIENT, draw(Id.Parent, Id.SmallBuffer))
    await gate.waitFor(() => gate.emitted.length > before, 'the new window to draw')
    const last = gate.emitted.at(-1)!
    if (last.type !== WorkerOutType.SurfaceCommit) throw new Error(`unexpected ${last.type}`)
    expect(last.payload.surfaceIncarnation).toBe(windows[1]!.surfaceIncarnation)
    expect(last.payload.fullFrame).toBe(true)
  })

  test('a late subsurface frame cannot draw in the new window', async () => {
    await gate.send(CLIENT, setup.concat(openWindow))
    await ackConfigure(gate, Id.ParentXdg)
    await gate.send(CLIENT, [
      makeSubsurface(Id.ChildSub, Id.Child, Id.Parent),
      subsurface(Id.ChildSub, WlSubsurfaceRequest.SetDesync),
      ...draw(Id.Parent, Id.SmallBuffer),
    ])
    gate.hold(WIDE)
    await gate.send(CLIENT, draw(Id.Child, Id.WideBuffer))
    await gate.reading()
    await gate.send(CLIENT, unmap(Id.Parent).concat(commit(Id.Parent)))
    await gate.send(CLIENT, draw(Id.Child, Id.SmallBuffer))
    gate.release()
    const childFrames = () =>
      gate.emitted.flatMap((m) =>
        m.type === WorkerOutType.SurfaceCommit && m.payload.surfaceId === Id.Child
          ? [m.payload]
          : [],
      )
    await gate.waitFor(() => childFrames().length >= 2, 'both subsurface frames')
    const late = childFrames().find((frame) => frame.bufferWidth === WIDE)!
    const next = childFrames().find((frame) => frame.bufferWidth === SMALL)!
    expect(next.surfaceIncarnation).not.toBe(late.surfaceIncarnation)
  })

  test('the late frame cannot map the new popup', async () => {
    await gate.send(CLIENT, setup.concat(openWindow, openPopup))
    await ackConfigure(gate, Id.ChildXdg)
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

test('a window that a subsurface resizes hears of it after the window commit still being read', async () => {
  await gate.send(CLIENT, setup.concat(openWindow))
  await ackConfigure(gate, Id.ParentXdg)
  gate.hold(WIDE)
  await gate.send(CLIENT, [
    makeSubsurface(Id.ChildSub, Id.Child, Id.Parent),
    ...draw(Id.Child, Id.WideBuffer),
    ...draw(Id.Parent, Id.SmallBuffer),
  ])
  await gate.reading()
  await gate.send(CLIENT, [
    subsurface(Id.ChildSub, WlSubsurfaceRequest.SetDesync),
    ...draw(Id.Child, Id.TinyBuffer),
  ])
  gate.release()
  const widths = () =>
    gate.emitted.flatMap((m) => {
      if (m.type === WorkerOutType.SurfaceTreeCommit) return m.updates[0]!.windowGeometry!.width
      return m.type === WorkerOutType.WindowGeometryChanged ? m.windowGeometry.width : []
    })
  await gate.waitFor(() => widths().length >= 2, 'both sizes of the window')
  expect(widths()).toEqual([WIDE, SMALL])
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
