import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  WlBufferEvent,
  WlPointerEvent,
  WorkerInType,
  WorkerOutType,
} from '../../../src/compositor/index'
import {
  CLIENT,
  createSurface,
  destroySurface,
  draw,
  getPointer,
  Id,
  makeSubsurface,
  NO_BUFFER,
  setCursor,
  setup,
  WIDE,
} from './worker-client'
import { commitOrder, createReadGate, type ReadGate } from './worker-harness'

describe('a client cursor', () => {
  let gate: ReadGate
  let serial: number

  beforeEach(async () => {
    gate = createReadGate()
    gate.connect(CLIENT)
    await gate.send(CLIENT, setup.concat(getPointer, draw(Id.Parent, Id.SmallBuffer)))
    gate.session.handleMessage({
      type: WorkerInType.PointerEnter,
      connectionGen: 1,
      surfaceId: Id.Parent,
      x: 0,
      y: 0,
    })
    const entered = () =>
      gate
        .events(CLIENT)
        .find((e) => e.objectId === Id.Pointer && e.opcode === WlPointerEvent.Enter)
    await gate.waitFor(() => entered() !== undefined, 'pointer focus')
    serial = entered()!.args[0]!
  })

  afterEach(() => gate.dispose())

  const cursors = () =>
    gate.emitted.flatMap((m) => (m.type === WorkerOutType.CursorUpdated ? [m.cursor] : []))
  const cursorsArrive = (count: number) =>
    gate.waitFor(() => cursors().length >= count, `${count} cursor updates`)

  test('hiding it follows the image that is still being read', async () => {
    gate.hold(WIDE)
    await gate.send(CLIENT, [setCursor(serial, Id.Child), ...draw(Id.Child, Id.WideBuffer)])
    await gate.reading()
    await gate.send(CLIENT, [setCursor(serial, NO_BUFFER)])
    gate.release()
    await cursorsArrive(2)
    expect(cursors().map((cursor) => cursor.hidden)).toEqual([false, true])
  })

  test('its image is no surface commit, but what it commits with is handled', async () => {
    await gate.send(CLIENT, [
      setCursor(serial, Id.Child),
      makeSubsurface(Id.GrandchildSub, Id.Grandchild, Id.Child),
      ...draw(Id.Grandchild, Id.TinyBuffer),
      ...draw(Id.Child, Id.WideBuffer),
    ])
    const released = () =>
      gate
        .events(CLIENT)
        .some((e) => e.objectId === Id.TinyBuffer && e.opcode === WlBufferEvent.Release)
    await cursorsArrive(1)
    await gate.waitFor(released, 'the release of the subsurface buffer')
    expect(cursors().map((cursor) => cursor.width)).toEqual([WIDE])
    expect(commitOrder(gate.emitted).flat()).not.toContain(String(Id.Child))
  })

  test('reading its image does not release the buffer of a new surface with its id', async () => {
    gate.hold(WIDE)
    const drawCursor = draw(Id.Child, Id.WideBuffer)
    await gate.send(CLIENT, [setCursor(serial, Id.Child), ...drawCursor])
    await gate.reading()
    await gate.send(CLIENT, [destroySurface(Id.Child), createSurface(Id.Child), ...drawCursor])
    gate.release()
    await cursorsArrive(1)
    await gate.send(CLIENT, [makeSubsurface(Id.ChildSub, Id.Child, Id.Parent)])
    const hasPixels = () =>
      gate.emitted.some((m) => m.type === WorkerOutType.SurfaceCommit && m.payload.pixels !== null)
    await gate.waitFor(hasPixels, 'the frame of the new surface')
  })

  test('an image still being read when the client disconnects is dropped', async () => {
    const other = 2
    gate.hold(WIDE)
    await gate.send(CLIENT, [setCursor(serial, Id.Child), ...draw(Id.Child, Id.WideBuffer)])
    await gate.reading()
    await gate.disconnect(CLIENT)
    gate.release()
    gate.connect(other)
    await gate.send(other, setup.concat(draw(Id.Inner, Id.SmallBuffer)))
    await gate.waitFor(
      () => commitOrder(gate.emitted).flat().includes(String(Id.Inner)),
      'another client to draw',
    )
    expect(cursors()).toEqual([])
  })
})
