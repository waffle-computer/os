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
  draw,
  getToplevel,
  getXdgSurface,
  Id,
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

test('refused 10+13 keeps the installed crop, hits and newer 15 and forces two full uploads', async () => {
  const { h, display, views, proof, replies } = page()
  const gate = createReadGate(h.receive, { stationary: true, webGpuCapable: false })
  page().onReply = (message) => queueMicrotask(() => gate.session.handleMessage(message))
  try {
    await open(gate)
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
  } finally {
    gate.dispose()
  }
})
