import { expect, test } from 'bun:test'
import {
  InterfaceName,
  WlShmFormat,
  WlShmPoolRequest,
  WlSurfaceRequest,
  WorkerInType,
} from '../../../src/compositor/index'
import { encodeWaylandReq } from '../../wayland-helpers'
import { WINDOW_ID } from './host-harness'
import { installStationary } from './stationary-host'
import {
  ackConfigure,
  CLIENT,
  commit,
  createSurface,
  destroyToplevel,
  destroyXdgSurface,
  draw,
  getToplevel,
  getXdgSurface,
  Id,
  leave,
  makeSubsurface,
  place,
  setDesync,
  setGeometry,
  setInputRegion,
  setup,
  surface,
  TINY,
  WIDE,
} from './worker-client'
import { createReadGate, inputTarget, type ReadGate } from './worker-harness'

const page = installStationary()
const CHILD = 13
const SIBLING = 15
const XDG = 41
const ROOT_BUFFER = 42
const CHILD_BUFFER = 43
const SIBLING_BUFFER = 44
const BYTES_PER_PIXEL = 4
const CROP = { x: 2, y: 2, width: 12, height: 12 }

function xrgb(id: number, size: number) {
  return encodeWaylandReq(Id.Pool, InterfaceName.WlShmPool, WlShmPoolRequest.CreateBuffer, [
    id,
    0,
    size,
    size,
    size * BYTES_PER_PIXEL,
    WlShmFormat.Xrgb8888,
  ])
}

function patch(id: number, buffer: number) {
  return [
    surface(id, WlSurfaceRequest.Attach, [buffer, 0, 0]),
    surface(id, WlSurfaceRequest.DamageBuffer, [0, 0, 1, 1]),
    commit(id),
  ]
}

async function open(gate: ReadGate) {
  const { replies } = page()
  gate.connect(CLIENT, false)
  await gate.send(
    CLIENT,
    setup.concat(
      createSurface(CHILD),
      createSurface(SIBLING),
      xrgb(ROOT_BUFFER, WIDE),
      xrgb(CHILD_BUFFER, TINY),
      xrgb(SIBLING_BUFFER, TINY),
      getXdgSurface(XDG, Id.Parent),
      getToplevel(XDG, Id.ParentRole),
      commit(Id.Parent),
    ),
  )
  await ackConfigure(gate, XDG)
  const children = [
    makeSubsurface(Id.ChildSub, CHILD, Id.Parent),
    makeSubsurface(Id.GrandchildSub, SIBLING, Id.Parent),
    place(Id.ChildSub, 3, 3),
    place(Id.GrandchildSub, 10, 10),
    setGeometry(XDG, CROP),
  ]
  await gate.send(
    CLIENT,
    children.concat(
      draw(CHILD, CHILD_BUFFER),
      draw(SIBLING, SIBLING_BUFFER),
      draw(Id.Parent, ROOT_BUFFER),
    ),
  )
  await gate.waitFor(() => replies.length >= 2, 'initial admission')
  expect(page().h.errors).toEqual([])
  expect(replies.map(({ type }) => type)).toEqual([
    WorkerInType.CommitDone,
    WorkerInType.CommitDone,
  ])
  replies.length = 0
}

async function holdGroup(gate: ReadGate) {
  const { proof, replies } = page()
  proof.arm()
  await gate.send(
    CLIENT,
    [setDesync(Id.GrandchildSub), place(Id.ChildSub, 8, 3)].concat(
      patch(CHILD, CHILD_BUFFER),
      patch(Id.Parent, ROOT_BUFFER),
    ),
  )
  await gate.waitFor(() => proof.read().held, '10 and 13 pending')
  await gate.send(
    CLIENT,
    setInputRegion(SIBLING, [0, 0, 1, TINY]).concat(patch(SIBLING, SIBLING_BUFFER)),
  )
  await gate.waitFor(() => replies.length > 0, 'independent 15 installed')
  expect(replies).toEqual([{ type: WorkerInType.CommitDone, commitId: 4 }])
  expect(proof.read().held).toBe(true)
}

function hits(host: HTMLElement) {
  const { hit } = page()
  return [hit(host, 3, 3), hit(host, 8, 3), hit(host, 10, 10), hit(host, 11, 10)]
}

async function withGate(run: (gate: ReadGate) => Promise<void>) {
  const { h } = page()
  const gate = createReadGate(h.receive, { stationary: true, webGpuCapable: false })
  page().onReply = (message) => queueMicrotask(() => gate.session.handleMessage(message))
  try {
    await open(gate)
    await run(gate)
  } finally {
    gate.dispose()
  }
}

async function waitCommitDone(gate: ReadGate, commitId: number, label: string) {
  const { replies } = page()
  await gate.waitFor(
    () => replies.some((m) => m.type === WorkerInType.CommitDone && m.commitId === commitId),
    label,
  )
}

test('refused 10+13 keeps the installed crop, hits and newer 15 and forces two full uploads', async () => {
  await withGate(async (gate) => {
    const { h, display, views, proof, replies } = page()
    const host = views.mountOf(WINDOW_ID)!
    const output = display.outputs[0]!
    const canvas = output.canvas!
    expect(hits(host)).toEqual([[CHILD], [Id.Parent], [SIBLING], [SIBLING]])
    await holdGroup(gate)
    const before = [[CHILD], [Id.Parent], [SIBLING], [Id.Parent]]
    expect(hits(host)).toEqual(before)
    const refresh = (id: number) => ({
      type: WorkerInType.SurfaceFullRefresh,
      ...inputTarget(gate.emitted, id),
    })
    output.refuse = true
    proof.release()
    await gate.waitFor(() => replies.length >= 4, 'refusal and acknowledgement')
    expect(replies.slice(1)).toEqual([
      refresh(Id.Parent),
      refresh(CHILD),
      { type: WorkerInType.CommitDone, commitId: 3 },
    ])
    expect(h.errors.join()).toContain('Refused before consumption')
    expect(views.mountOf(WINDOW_ID)).toBe(host)
    expect(host.style.clipPath).toBe('inset(2px 2px 2px 2px)')
    expect(host.children[0]).toBe(canvas)
    expect(hits(host)).toEqual(before)
    expect(Array.from(output.sequences.values())).toEqual([1, 1, 2])
    expect(output.pending.size).toBe(0)
    output.refuse = false
    await gate.send(CLIENT, patch(CHILD, CHILD_BUFFER).concat(patch(Id.Parent, ROOT_BUFFER)))
    await gate.waitFor(() => replies.length >= 5, 'replacement installed')
    expect(replies.slice(4)).toEqual([{ type: WorkerInType.CommitDone, commitId: 5 }])
    expect(
      output.uploads.map((batch) => batch.map(({ frame }) => frame.pixels.byteLength)),
    ).toEqual([[1024, 64, 64], [4, 4], [4], [1024, 64]])
    expect(output.uploads.at(-1)!.every(({ frame }) => !frame.packedRects)).toBe(true)
    expect(hits(host)).toEqual([[Id.Parent], [CHILD], [SIBLING], [Id.Parent]])
    expect(Array.from(output.sequences.values())).toEqual([3, 3, 2])
  })
})

test('destroying a child role during a wide read refreshes surviving owners without onError', async () => {
  await withGate(async (gate) => {
    const { h, display, views, replies } = page()
    const host = views.mountOf(WINDOW_ID)!
    const output = display.outputs[0]!
    gate.hold(WIDE)
    await gate.send(CLIENT, patch(Id.Parent, ROOT_BUFFER))
    await gate.reading(1)

    await gate.send(CLIENT, [leave(Id.ChildSub)])
    gate.release(WIDE)
    await waitCommitDone(gate, 3, 'obsolete commit acknowledged')

    expect(h.errors).toEqual([])
    expect(replies).toEqual([
      { type: WorkerInType.SurfaceFullRefresh, ...inputTarget(gate.emitted, Id.Parent) },
      { type: WorkerInType.CommitDone, commitId: 3 },
    ])
    expect(hits(host)).toEqual([[Id.Parent], [Id.Parent], [SIBLING], [SIBLING]])

    await gate.send(CLIENT, patch(Id.Parent, ROOT_BUFFER))
    await waitCommitDone(gate, 4, 'subsequent parent repaint')
    expect(h.errors).toEqual([])
    expect(output.uploads.at(-1)![0]!.frame.pixels.byteLength).toBe(WIDE * WIDE * BYTES_PER_PIXEL)
  })
})

test('destroying the toplevel during a wide read acknowledges cleanly without refresh or onError', async () => {
  await withGate(async (gate) => {
    const { h, replies } = page()
    gate.hold(WIDE)
    await gate.send(CLIENT, patch(Id.Parent, ROOT_BUFFER))
    await gate.reading(1)

    await gate.send(CLIENT, [destroyToplevel(Id.ParentRole), destroyXdgSurface(XDG)])
    gate.release(WIDE)
    await waitCommitDone(gate, 3, 'obsolete toplevel commit acknowledged')

    expect(h.errors).toEqual([])
    expect(replies).toEqual([{ type: WorkerInType.CommitDone, commitId: 3 }])
  })
})

test('a fresh child linked before its first buffer installs on its first independent desync draw', async () => {
  await withGate(async (gate) => {
    const { h, display, views } = page()
    const host = views.mountOf(WINDOW_ID)!
    const output = display.outputs[0]!
    const FRESH = 50
    const FRESH_SUB = 51
    const FRESH_BUFFER = 52

    await gate.send(CLIENT, [
      createSurface(FRESH),
      xrgb(FRESH_BUFFER, TINY),
      makeSubsurface(FRESH_SUB, FRESH, Id.Parent),
      place(FRESH_SUB, 8, 4),
      commit(Id.Parent),
    ])
    await waitCommitDone(gate, 3, 'parent commit linking undrawn child')
    expect(h.errors).toEqual([])
    expect(page().hit(host, 8, 4)).toEqual([Id.Parent])

    await gate.send(CLIENT, [setDesync(FRESH_SUB)].concat(draw(FRESH, FRESH_BUFFER)))
    await waitCommitDone(gate, 4, 'desync child first draw')
    expect(h.errors).toEqual([])
    expect(output.decisions.at(-1)!.map((layer) => [layer.x, layer.y])).toContainEqual([8, 4])
    expect(page().hit(host, 8, 4)).toEqual([FRESH])
  })
})
