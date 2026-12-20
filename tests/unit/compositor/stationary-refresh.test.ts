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
  destroySurface,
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
  setSync,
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

const FRESH = 50
const FRESH_SUB = 51
const FRESH_BUFFER = 52

function linkFresh(withBuffer: boolean) {
  const setupFresh = [createSurface(FRESH)]
  if (withBuffer) setupFresh.push(xrgb(FRESH_BUFFER, TINY))
  return setupFresh.concat(makeSubsurface(FRESH_SUB, FRESH, Id.Parent), place(FRESH_SUB, 8, 4))
}

async function drawFreshDesync(gate: ReadGate, commitId: number, label: string) {
  await gate.send(CLIENT, [setDesync(FRESH_SUB)].concat(draw(FRESH, FRESH_BUFFER)))
  await waitCommitDone(gate, commitId, label)
}

function expectFreshVisible() {
  const { h, display, views } = page()
  const host = views.mountOf(WINDOW_ID)!
  const output = display.outputs[0]!
  expect(h.errors).toEqual([])
  expect(output.decisions.at(-1)!.map((layer) => [layer.x, layer.y])).toContainEqual([8, 4])
  expect(page().hit(host, 8, 4)).toEqual([FRESH])
}

test('a fresh child linked before its first buffer installs on its first independent desync draw', async () => {
  await withGate(async (gate) => {
    const { h, views } = page()
    const host = views.mountOf(WINDOW_ID)!

    await gate.send(CLIENT, linkFresh(true).concat(commit(Id.Parent)))
    await waitCommitDone(gate, 3, 'parent commit linking undrawn child')
    expect(h.errors).toEqual([])
    expect(page().hit(host, 8, 4)).toEqual([Id.Parent])

    await drawFreshDesync(gate, 4, 'desync child first draw')
    expectFreshVisible()
  })
})

test('a first desync draw survives while its parent link read is held', async () => {
  await withGate(async (gate) => {
    const { h, replies } = page()

    gate.hold(WIDE)
    await gate.send(CLIENT, linkFresh(true).concat(patch(Id.Parent, ROOT_BUFFER)))
    await gate.reading(1)

    await drawFreshDesync(gate, 4, 'desync child draw during held parent read')
    expect(h.errors).toEqual([])
    expect(replies).toEqual([{ type: WorkerInType.CommitDone, commitId: 4 }])

    gate.release(WIDE)
    await waitCommitDone(gate, 3, 'parent link commit released')
    expect(replies).toEqual([
      { type: WorkerInType.CommitDone, commitId: 4 },
      { type: WorkerInType.CommitDone, commitId: 3 },
    ])
    expectFreshVisible()
  })
})

test('a first desync draw installs cleanly when its parent linking group is already staged and held', async () => {
  await withGate(async (gate) => {
    const { h, proof, replies } = page()

    proof.arm()
    await gate.send(
      CLIENT,
      linkFresh(true).concat(patch(CHILD, CHILD_BUFFER), patch(Id.Parent, ROOT_BUFFER)),
    )
    await gate.waitFor(() => proof.read().held, 'parent linking group held')

    await drawFreshDesync(gate, 4, 'desync child draw while parent group held')
    expect(h.errors).toEqual([])
    expect(proof.read().held).toBe(true)

    proof.release()
    await waitCommitDone(gate, 3, 'held parent linking group released')
    expect(replies).toEqual([
      { type: WorkerInType.CommitDone, commitId: 4 },
      { type: WorkerInType.CommitDone, commitId: 3 },
    ])
    expectFreshVisible()
  })
})

test('unlinking a fresh pending child while its parent group is held cancels cleanly without onError', async () => {
  await withGate(async (gate) => {
    const p = page()
    p.proof.arm()
    await gate.send(
      CLIENT,
      linkFresh(false).concat(patch(CHILD, CHILD_BUFFER), patch(Id.Parent, ROOT_BUFFER)),
    )
    await gate.waitFor(() => p.proof.read().held, 'parent group linking fresh child held')

    await gate.send(CLIENT, [leave(FRESH_SUB)])
    p.proof.release()
    await waitCommitDone(gate, 3, 'obsolete parent group acknowledged')

    expect(p.h.errors).toEqual([])
    expect(p.replies).toEqual([
      { type: WorkerInType.SurfaceFullRefresh, ...inputTarget(gate.emitted, Id.Parent) },
      { type: WorkerInType.SurfaceFullRefresh, ...inputTarget(gate.emitted, CHILD) },
      { type: WorkerInType.CommitDone, commitId: 3 },
    ])
    expect(p.display.outputs[0]!.pending.size).toBe(0)
    expect(p.hit(p.views.mountOf(WINDOW_ID)!, 8, 4)).toEqual([Id.Parent])
  })
})

test('a first desync draw after layer selection preserves the parent link and publishes its pixels', async () => {
  await withGate(async (gate) => {
    const { h, display, replies } = page()
    const output = display.outputs[0]!
    const presentStarted = Promise.withResolvers<void>()
    const resumePresent = Promise.withResolvers<void>()
    output.beforeCurrent = () => {
      output.beforeCurrent = undefined
      presentStarted.resolve()
      return resumePresent.promise
    }

    try {
      await gate.send(CLIENT, linkFresh(true).concat(patch(Id.Parent, ROOT_BUFFER)))
      await presentStarted.promise

      await drawFreshDesync(gate, 4, 'desync child draw during output.present')
      expect(h.errors).toEqual([])
      expect(replies).toEqual([{ type: WorkerInType.CommitDone, commitId: 4 }])

      resumePresent.resolve()
      await waitCommitDone(gate, 3, 'parent link commit resumed')
    } finally {
      resumePresent.resolve()
    }

    expect(h.errors).toEqual([])
    expect(replies).toEqual([
      { type: WorkerInType.CommitDone, commitId: 4 },
      { type: WorkerInType.CommitDone, commitId: 3 },
    ])
    expectFreshVisible()
  })
})

test('switching a drawn desync child back to sync uploads a complete merged initial image', async () => {
  await withGate(async (gate) => {
    const { h, display, replies } = page()
    const output = display.outputs[0]!
    const INITIAL_COLOR = 0xff112233
    const PATCH_COLOR = 0xffaabbcc
    const memory = new Uint32Array(WIDE * WIDE)
    memory.fill(INITIAL_COLOR)
    gate.useMemory(memory)

    await gate.send(CLIENT, linkFresh(true).concat(setDesync(FRESH_SUB), draw(FRESH, FRESH_BUFFER)))
    await waitCommitDone(gate, 3, 'desync child initial full draw before parent commit')
    expect(h.errors).toEqual([])

    memory[0] = PATCH_COLOR
    await gate.send(
      CLIENT,
      [setSync(FRESH_SUB)].concat(patch(FRESH, FRESH_BUFFER), patch(Id.Parent, ROOT_BUFFER)),
    )
    await waitCommitDone(gate, 4, 'sync child patch committed with parent')

    expect(h.errors).toEqual([])
    expect(replies).toEqual([
      { type: WorkerInType.CommitDone, commitId: 3 },
      { type: WorkerInType.CommitDone, commitId: 4 },
    ])
    expectFreshVisible()

    const freshLayer = output.decisions.at(-1)!.find((layer) => layer.x === 8 && layer.y === 4)!
    const freshBytes = output.pixels.get(freshLayer.image)!
    const freshPixels = new Uint32Array(
      freshBytes.buffer,
      freshBytes.byteOffset,
      freshBytes.byteLength / BYTES_PER_PIXEL,
    )
    expect(freshPixels).toHaveLength(TINY * TINY)
    expect(freshPixels[0]).toBe(PATCH_COLOR)
    for (let i = 1; i < freshPixels.length; i++) {
      expect(freshPixels[i]).toBe(INITIAL_COLOR)
    }
  })
})

test('rejected placement releases its retirement scope so later surface churn prunes to zero', async () => {
  await withGate(async (gate) => {
    const { h, proof, replies } = page()
    const TEMP = 99
    const CHURN_CYCLES = 1000
    const CHUNK = 100

    await gate.send(
      CLIENT,
      [setGeometry(XDG, { ...CROP, x: 3 })].concat(patch(Id.Parent, ROOT_BUFFER)),
    )
    await waitCommitDone(gate, 3, 'rejected placement commit acknowledged')
    expect(h.errors.join()).toContain('Unsupported stationary placement')
    expect(replies).toEqual([
      { type: WorkerInType.SurfaceFullRefresh, ...inputTarget(gate.emitted, Id.Parent) },
      { type: WorkerInType.CommitDone, commitId: 3 },
    ])
    h.errors.length = 0

    await gate.send(CLIENT, [setGeometry(XDG, CROP)].concat(patch(Id.Parent, ROOT_BUFFER)))
    await waitCommitDone(gate, 4, 'restored crop repaint acknowledged')
    expect(h.errors).toEqual([])

    for (let done = 0; done < CHURN_CYCLES; done += CHUNK) {
      const batch: Uint8Array[] = []
      for (let i = 0; i < CHUNK; i++) {
        batch.push(createSurface(TEMP), destroySurface(TEMP))
      }
      await gate.send(CLIENT, batch)
    }

    await gate.send(CLIENT, patch(Id.Parent, ROOT_BUFFER))
    await waitCommitDone(gate, 5, 'post-churn repaint acknowledged')
    expect(h.errors).toEqual([])
    expect(proof.read().retiredCount).toBe(0)
  })
})
