import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { NO_LINK } from '../../../src/compositor/ports'
import {
  WlBufferEvent,
  WlCallbackEvent,
  WlPointerError,
  WlPointerEvent,
  WorkerInType,
  WorkerOutType,
} from '../../../src/compositor/index'
import {
  CLIENT,
  commit,
  createSurface,
  destroyBuffer,
  destroySurface,
  draw,
  getPointer,
  getXdgSurface,
  Id,
  makeSubsurface,
  NO_BUFFER,
  requestFrame,
  setCursor,
  setup,
  SMALL,
  WIDE,
} from './worker-client'
import { installPage, layer } from './page-harness'
import { commitOrder, createReadGate, inputTarget, type ReadGate } from './worker-harness'

describe('a client cursor', () => {
  let gate: ReadGate
  let serial: number

  beforeEach(async () => {
    gate = createReadGate()
    gate.connect(CLIENT)
    await gate.send(CLIENT, setup.concat(getPointer, draw(Id.Parent, Id.SmallBuffer)))
    const isShown = () => commitOrder(gate.emitted).flat().includes(String(Id.Parent))
    await gate.waitFor(isShown, 'the frame of the window')
    const target = inputTarget(gate.emitted, Id.Parent)
    gate.session.handleMessage({
      type: WorkerInType.PointerEnter,
      ...target,
      newestLink: NO_LINK,
      rootIncarnation: target.surfaceIncarnation,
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

  test('is read once for each frame, however often the client sets it', async () => {
    await gate.send(CLIENT, [setCursor(serial, Id.Child), ...draw(Id.Child, Id.WideBuffer)])
    await cursorsArrive(1)
    const releases = () =>
      gate
        .events(CLIENT)
        .filter((e) => e.objectId === Id.WideBuffer && e.opcode === WlBufferEvent.Release).length
    await gate.waitFor(() => releases() === 1, 'the release of the cursor buffer')
    const [first] = cursors()
    const size = first!.pixels!.byteLength

    // The buffer is the client's again, which may draw in it. Any read waits from here on.
    gate.hold(WIDE)
    await gate.send(CLIENT, [setCursor(serial, NO_BUFFER), setCursor(serial, Id.Child)])
    await cursorsArrive(3)
    await gate.send(CLIENT, [])
    expect(releases()).toBe(1)

    // It may also destroy the buffer, which then can't be released or read again.
    await gate.send(CLIENT, [destroyBuffer(Id.WideBuffer), setCursor(serial, Id.Child)])
    await cursorsArrive(4)
    expect(cursors().map(({ hidden }) => hidden)).toEqual([false, true, false, false])
    expect(cursors().at(-1)!.pixels!.byteLength).toBe(size)
  })

  test('set again while its image is read shows twice, for one release', async () => {
    gate.hold(WIDE)
    await gate.send(CLIENT, [setCursor(serial, Id.Child), ...draw(Id.Child, Id.WideBuffer)])
    await gate.reading()
    await gate.send(CLIENT, [setCursor(serial, Id.Child)])
    gate.release()
    await cursorsArrive(2)
    await gate.send(CLIENT, [])
    const releases = gate
      .events(CLIENT)
      .filter((e) => e.objectId === Id.WideBuffer && e.opcode === WlBufferEvent.Release)
    expect(releases).toHaveLength(1)
    expect(cursors().map(({ pixels }) => pixels?.byteLength)).toEqual([1024, 1024])
  })

  test('is no surface that has an xdg_surface', async () => {
    const error = await gate.fail(CLIENT, [
      getXdgSurface(Id.ChildXdg, Id.Child),
      setCursor(serial, Id.Child),
    ])
    expect(error).toEqual({ objectId: Id.Pointer, code: WlPointerError.Role })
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

describe('a frame callback of a cursor surface', () => {
  const page = installPage()
  const isAnswer = ({ objectId, opcode }: { objectId: number; opcode: number }) =>
    objectId === Id.FrameCallback && opcode === WlCallbackEvent.Done
  const answers = () => page().gate.events(CLIENT).filter(isAnswer).length

  beforeEach(async () => {
    await page().send([getPointer], draw(Id.Parent, Id.SmallBuffer))
    await page().shows({ [Id.Parent]: [layer(Id.Parent, SMALL)] })
    page().pointer('pointermove', Id.Parent, 1, 1)
    page().step()
    await page().send()
    const { args } = page()
      .gate.events(CLIENT)
      .find((e) => e.objectId === Id.Pointer && e.opcode === WlPointerEvent.Enter)!
    await page().send(setCursor(args[0]!, Id.Child))
    page().step()
  })

  const commits = [
    { that: 'draws its image', requests: draw(Id.Child, Id.WideBuffer) },
    { that: 'brings no image', requests: [commit(Id.Child)] },
  ]
  test.each(commits)('is answered for a commit that $that', async ({ requests }) => {
    await page().send(requestFrame(Id.Child, Id.FrameCallback), requests)
    expect(answers()).toBe(0)
    await page().until(
      () => answers() === 1,
      () => 'the frame callback',
    )
  })
})
