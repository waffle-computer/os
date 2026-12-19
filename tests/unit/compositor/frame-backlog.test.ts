import { beforeEach, describe, expect, test } from 'bun:test'
import {
  InterfaceName,
  WlCallbackEvent,
  WlShmPoolRequest,
  WlSurfaceRequest,
  WorkerOutType,
} from '../../../src/compositor/index'
import { encodeWaylandReq } from '../../wayland-helpers'
import { GpuPainter } from './gpu-painter'
import { installPage, layer, recordSizes, type Screen } from './page-harness'
import {
  ackConfigure,
  CLIENT,
  commit,
  createBuffer,
  destroyBuffer,
  destroySurface,
  draw,
  hideWindow,
  Id,
  leave,
  makeSubsurface,
  openOther,
  openPopup,
  place,
  reposition,
  requestFrame,
  setDesync,
  SMALL,
  surface,
  TINY,
  unmap,
  WIDE,
} from './worker-client'
import { commitOrder } from './worker-harness'

/** Numbers the objects that a test makes on top of those of the setup. */
const FIRST_NEW_ID = 100
const MANY_FRAMES = 200
/** More buffers than the compositor keeps back of a client that ignores their release. */
const FEW_BUFFERS = 10
/** More frames than the compositor keeps replaced buffers of. */
const BURST = 12

const drawWindow = draw(Id.Parent, Id.WideBuffer)
const drawChild = draw(Id.Child, Id.SmallBuffer)
/** The child at (40, 30) in the window. */
const childInWindow = [makeSubsurface(Id.ChildSub, Id.Child, Id.Parent), place(Id.ChildSub, 40, 30)]
const WINDOW_LAYER = layer(Id.Parent, WIDE)
const CHILD_LAYER = layer(Id.Child, SMALL, 40, 30)

describe('a page that is behind with a frame', () => {
  const page = installPage()
  let heldAt = 0

  /** The surfaces of each commit since the one that is held. */
  const commitsSent = () => commitOrder(page().gate.emitted.slice(heldAt))

  /** Sends what draws, and keeps the page from showing it. The next frame is read meanwhile. */
  async function holdFrame(...requests: readonly (readonly Uint8Array[])[]): Promise<void> {
    heldAt = page().gate.emitted.length
    page().host.display.hold = true
    await page().send(...requests)
    await page().until(
      () => page().host.display.inFlight > 0,
      () => 'a frame on its way to the screen',
    )
  }

  /** As `holdFrame`, and has the next commit of these surfaces read too. What follows waits. */
  async function holdTwo(
    surfaces: readonly number[],
    ...requests: readonly (readonly Uint8Array[])[]
  ): Promise<void> {
    await holdFrame(...requests)
    await page().send(surfaces.map(commit))
  }

  /** The page shows the held frame, and gets the next one. */
  async function takeNext(): Promise<void> {
    const before = commitsSent().length
    page().host.display.settle()
    await page().until(
      () => commitsSent().length > before,
      () => 'the next frame',
    )
    await page().send()
  }

  /** The page shows the held frame and all that waits behind it. */
  async function catchUp(screen: Screen): Promise<void> {
    page().host.display.hold = false
    page().host.display.settle()
    await page().shows(screen)
    expect(page().host.errors).toEqual([])
    expect(page().early).toEqual([])
  }

  /** Runs the page and the worker while they have nothing new to show. */
  async function letPass(): Promise<void> {
    for (let turn = 0; turn < 5; turn++) {
      page().step()
      await page().send()
    }
  }

  test('gets the frame that was read ahead, and then only the last', async () => {
    await holdFrame(drawWindow)
    const buffers = Array.from({ length: MANY_FRAMES }, (_, index) => FIRST_NEW_ID + index)
    const sizeOf = (buffer: number) => (buffer === buffers.at(-1) ? TINY : SMALL)
    for (const buffer of buffers) {
      await page().send([createBuffer(buffer, sizeOf(buffer))], draw(Id.Parent, buffer))
    }
    expect(commitsSent()).toHaveLength(1)
    expect(page().gate.reads).toEqual([WIDE, SMALL])
    const kept = buffers.filter((buffer) => page().releases(buffer) === 0)
    expect(kept.length).toBeLessThanOrEqual(FEW_BUFFERS)

    await catchUp({ [Id.Parent]: [layer(Id.Parent, TINY)] })
    await letPass()
    expect(commitsSent()).toHaveLength(3)
    expect(page().gate.reads).toEqual([WIDE, SMALL, TINY])
    expect(buffers.filter((buffer) => page().releases(buffer) !== 1)).toEqual([])
  })

  test('gets only the first and last frames if the burst ends during the first read', async () => {
    const { gate } = page()
    heldAt = gate.emitted.length
    gate.hold(SMALL)
    await page().send(childInWindow, drawChild, drawWindow, setDesync(Id.ChildSub))
    await gate.reading()
    await page().send(drawChild)
    await page().send(draw(Id.Child, Id.TinyBuffer))
    expect(commitsSent()).toEqual([])
    expect(gate.reads).toEqual([WIDE, SMALL])

    gate.release()
    await catchUp({ [Id.Parent]: [WINDOW_LAYER, layer(Id.Child, TINY, 40, 30)] })
    expect(commitsSent()).toEqual([[String(Id.Parent), String(Id.Child)], [String(Id.Child)]])
    expect(gate.reads).toEqual([WIDE, SMALL, TINY])
  })

  test('gives the client no buffer back before it can take another frame', async () => {
    const releases = () =>
      [Id.WideBuffer, Id.SmallBuffer, Id.TinyBuffer].map((id) => page().releases(id))
    await holdFrame(drawWindow)
    expect(releases()).toEqual([1, 0, 0])
    await page().send(draw(Id.Parent, Id.SmallBuffer), draw(Id.Parent, Id.TinyBuffer))
    await page().send(drawWindow)
    await letPass()
    expect(releases()).toEqual([1, 0, 0])
    await takeNext()
    expect(releases()).toEqual([1, 1, 1])
    expect(page().gate.reads).toEqual([WIDE, SMALL, WIDE])
    await takeNext()
    expect(releases()).toEqual([2, 1, 1])
    await catchUp({ [Id.Parent]: [WINDOW_LAYER] })
    expect(releases()).toEqual([2, 1, 1])
  })

  const patch = (x: number) => [
    surface(Id.Parent, WlSurfaceRequest.Attach, [Id.WideBuffer, 0, 0]),
    surface(Id.Parent, WlSurfaceRequest.DamageBuffer, [x, 0, 2, 2]),
    commit(Id.Parent),
  ]
  const patched = (x: number) => ({ x, y: 0, width: 2, height: 2 })
  /** What each commit since the held one brought of the window. */
  const uploads = () =>
    page()
      .gate.emitted.slice(heldAt)
      .flatMap((message) =>
        message.type === WorkerOutType.SurfaceCommit ? [message.payload.packedRects] : [],
      )

  test('gets everything that changed since its last frame', async () => {
    await holdFrame(drawWindow)
    for (const x of [1, 5, 9]) await page().send(patch(x))
    await catchUp({ [Id.Parent]: [WINDOW_LAYER] })
    await page().until(
      () => uploads().length === 3,
      () => 'the patches',
    )
    expect(uploads().slice(1)).toMatchObject([[patched(1)], [patched(5), patched(9)]])
  })

  test('gets what the first of many frames changed that its client sends at once', async () => {
    await holdFrame(drawWindow)
    await catchUp({ [Id.Parent]: [WINDOW_LAYER] })
    heldAt = page().gate.emitted.length
    const burst = Array.from({ length: BURST }, (_, index) => patch(index === 0 ? 12 : 1))
    await page().send(burst.flat())
    await page().until(
      () => uploads().length === 2,
      () => 'the burst',
    )
    expect(uploads()[0]).toMatchObject([patched(12)])
    expect(uploads()[1]).not.toEqual([])
    await page().send()
    expect(page().gate.reads).toHaveLength(3)
    expect(page().releases(Id.WideBuffer)).toBe(2)
  })

  test('gets a frame that many others replaced while a lost one was read again', async () => {
    await holdFrame(drawWindow)
    await page().send(patch(1))
    page().gate.hold(WIDE)
    page().host.display.hold = false
    page().host.display.fail(new Error('the display lost the frame'))
    page().step()
    await page().gate.reading()

    await page().send(patch(5))
    for (let frame = 0; frame < BURST; frame++) await page().send(patch(9))
    page().gate.release()
    await page().until(
      () => uploads().length === 4,
      () => 'the frames that waited',
    )
    const everything = { x: 0, y: 0, width: WIDE, height: WIDE }
    expect(uploads().slice(1, 3)).toMatchObject([[everything], [patched(5)]])
    expect(uploads()[3]).not.toEqual([])
    await page().send()
    expect(page().gate.reads).toHaveLength(5)
    expect(page().releases(Id.WideBuffer)).toBe(2)
  })

  test('gets all of the frame that was read ahead when it lost the one before', async () => {
    const everything = { x: 0, y: 0, width: WIDE, height: WIDE }
    await holdFrame(drawWindow)
    await page().send(patch(1))
    expect(page().releases(Id.WideBuffer)).toBe(1)
    page().host.display.hold = false
    page().host.display.fail(new Error('the display lost the frame'))
    await page().until(
      () => uploads().length === 2,
      () => 'the frame that was read ahead',
    )
    expect(uploads()[1]).toMatchObject([everything])
    await page().send()
    expect(page().releases(Id.WideBuffer)).toBe(2)
  })

  describe('whose client destroys its buffers and their pool', () => {
    const destroyAll = [Id.WideBuffer, Id.SmallBuffer, Id.TinyBuffer]
      .map(destroyBuffer)
      .concat(encodeWaylandReq(Id.Pool, InterfaceName.WlShmPool, WlShmPoolRequest.Destroy, []))
    const memoryIsClosed = () =>
      page().until(
        () => page().gate.openFiles.size === 0,
        () => 'the memory of the client to be closed',
      )

    test('shows the frame that waits, and then closes the memory', async () => {
      await holdTwo([Id.Parent], drawWindow)
      await page().send(draw(Id.Parent, Id.SmallBuffer), destroyAll)
      expect(page().gate.openFiles.size).toBe(1)
      await catchUp({ [Id.Parent]: [layer(Id.Parent, SMALL)] })
      await memoryIsClosed()
    })

    test('closes the memory when the client goes away', async () => {
      await holdFrame(drawWindow)
      await page().send(draw(Id.Parent, Id.SmallBuffer), draw(Id.Parent, Id.TinyBuffer), destroyAll)
      expect(page().gate.reads).toEqual([WIDE, SMALL])
      expect(page().gate.openFiles.size).toBe(1)
      await page().gate.disconnect(CLIENT)
      await memoryIsClosed()
    })
  })

  test('does not hold up another window', async () => {
    await page().send(openOther)
    await ackConfigure(page().gate, Id.OtherXdg)
    page().gate.hold(WIDE)
    await page().send(drawWindow)
    await page().gate.reading()
    await page().send(draw(Id.Parent, Id.TinyBuffer), draw(Id.Other, Id.SmallBuffer))
    await page().shows({ [Id.Other]: [layer(Id.Other, SMALL)] })
    page().gate.release()
    await page().shows({
      [Id.Parent]: [layer(Id.Parent, TINY)],
      [Id.Other]: [layer(Id.Other, SMALL)],
    })
  })

  test('shows the window and its subsurface together, whatever they drew meanwhile', async () => {
    await holdTwo([Id.Child, Id.Parent], childInWindow, drawChild, drawWindow)
    await page().send([setDesync(Id.ChildSub)], draw(Id.Child, Id.TinyBuffer))
    await page().send(draw(Id.Parent, Id.SmallBuffer), [place(Id.ChildSub, 4, 5)])
    await page().send(commit(Id.Parent), drawChild, draw(Id.Child, Id.TinyBuffer))
    await catchUp({ [Id.Parent]: [layer(Id.Parent, SMALL), layer(Id.Child, TINY, 4, 5)] })
    expect(commitsSent().length).toBeLessThanOrEqual(4)
  })

  test('shows a subsurface in its place that was hidden and shown again meanwhile', async () => {
    await holdTwo([Id.Parent], drawWindow)
    await page().send(childInWindow, drawChild, drawWindow)
    await page().send([setDesync(Id.ChildSub)], unmap(Id.Child))
    await page().send(draw(Id.Child, Id.TinyBuffer))
    await catchUp({ [Id.Parent]: [WINDOW_LAYER, layer(Id.Child, TINY, 40, 30)] })
    expect(page().order(Id.Parent)).toEqual([0, 1])
  })

  test('leaves a subsurface hidden that was hidden last', async () => {
    await holdTwo([Id.Child, Id.Parent], childInWindow, drawChild, drawWindow)
    await page().send([setDesync(Id.ChildSub)], drawChild, unmap(Id.Child))
    expect(page().releases(Id.SmallBuffer)).toBe(1)
    await catchUp({ [Id.Parent]: [WINDOW_LAYER] })
    await page().send()
    expect(page().releases(Id.SmallBuffer)).toBe(2)
    expect(page().gate.reads.filter((width) => width === SMALL)).toHaveLength(1)
  })

  test('keeps a subsurface that moved away while its old window closed', async () => {
    await page().send(openOther)
    await ackConfigure(page().gate, Id.OtherXdg)
    await page().send(draw(Id.Other, Id.WideBuffer), childInWindow, drawChild, drawWindow)
    await page().shows({
      [Id.Parent]: [WINDOW_LAYER, CHILD_LAYER],
      [Id.Other]: [layer(Id.Other, WIDE)],
    })
    await holdTwo([Id.Child, Id.Parent], drawWindow)
    await page().send(drawChild, drawWindow)
    await page().send(
      [leave(Id.ChildSub), makeSubsurface(Id.GrandchildSub, Id.Child, Id.Other)],
      [commit(Id.Other), setDesync(Id.GrandchildSub)],
      draw(Id.Child, Id.TinyBuffer),
    )
    await page().send(hideWindow)
    await catchUp({ [Id.Other]: [layer(Id.Other, WIDE), layer(Id.Child, TINY)] })
  })

  describe('of a popup', () => {
    const OPENED_AT = -WIDE / 2

    beforeEach(async () => {
      await page().send(drawWindow, openPopup)
      await ackConfigure(page().gate, Id.ChildXdg)
    })

    test('shows its last frame where the client was last told', async () => {
      await holdTwo([Id.Child], drawChild)
      for (const [token, offset] of [
        [1, 30],
        [2, 50],
      ] as const) {
        await page().send(reposition(token, offset, offset))
        await ackConfigure(page().gate, Id.ChildXdg)
        await page().send(draw(Id.Child, Id.TinyBuffer))
      }
      await page().send([commit(Id.Child)])
      await catchUp({ [Id.Parent]: [WINDOW_LAYER], [Id.Child]: [layer(Id.Child, TINY)] })
      expect(page().popupAt(Id.Child)).toEqual({ x: OPENED_AT + 50, y: OPENED_AT + 50 })
    })

    test('shows its last frame with the subsurface it got meanwhile', async () => {
      await holdTwo([Id.Child], drawChild)
      await page().send(
        [makeSubsurface(Id.GrandchildSub, Id.Grandchild, Id.Child)],
        draw(Id.Grandchild, Id.SmallBuffer),
        drawChild,
      )
      await page().send(draw(Id.Child, Id.TinyBuffer))
      await catchUp({
        [Id.Parent]: [WINDOW_LAYER],
        [Id.Child]: [layer(Id.Child, TINY), layer(Id.Grandchild, SMALL)],
      })
    })
  })

  describe('of a window that was configured', () => {
    let sizes: ReturnType<typeof recordSizes>

    beforeEach(async () => {
      await page().send(drawWindow)
      await page().shows({ [Id.Parent]: [WINDOW_LAYER] })
      sizes = recordSizes(page())
      await holdTwo([Id.Parent], drawWindow)
    })

    /** Which configure the window's next frame answers. */
    const answerOfNextFrame = async () => {
      await page().send(draw(Id.Parent, Id.TinyBuffer))
      await page().shows({ [Id.Parent]: [layer(Id.Parent, TINY)] })
      return sizes().at(-1)!.answers
    }

    test('takes the last frame for the answer, also after a commit that shows nothing', async () => {
      await page().maximize(true)
      await page().send(draw(Id.Parent, Id.SmallBuffer), [commit(Id.Parent)])
      await catchUp({ [Id.Parent]: [layer(Id.Parent, SMALL)] })
      const answer = sizes().at(-1)!
      expect(answer).toMatchObject({ width: SMALL, height: SMALL })
      expect(await answerOfNextFrame()).toBe(answer.answers)
    })

    test('does not take a commit that shows nothing for the answer', async () => {
      await page().send(draw(Id.Parent, Id.SmallBuffer))
      await page().maximize(true)
      await page().send([commit(Id.Parent)])
      await catchUp({ [Id.Parent]: [layer(Id.Parent, SMALL)] })
      const { answers } = sizes().at(-1)!
      expect(await answerOfNextFrame()).toBeGreaterThan(answers)
    })
  })

  describe('when a surface goes away', () => {
    const retiredAt = (id: number) =>
      page().gate.emitted.findIndex(
        (message) => message.type === WorkerOutType.SurfaceRetired && message.surfaceId === id,
      )

    test('drops the frame that waits, and gives the client its buffer', async () => {
      await holdTwo([Id.Parent], drawWindow)
      await page().send(draw(Id.Parent, Id.SmallBuffer), draw(Id.Parent, Id.TinyBuffer), hideWindow)
      expect([Id.SmallBuffer, Id.TinyBuffer].map((id) => page().releases(id))).toEqual([1, 1])
      await letPass()
      expect(page().gate.reads).toEqual([WIDE])
      await catchUp({})
      await page().until(
        () => page().host.host.surfaceCount === 0,
        () => 'the page to drop the window',
      )
    })

    test('shows the window, whose frame on its way still has the subsurface', async () => {
      await holdFrame(childInWindow, drawChild, drawWindow)
      await page().send([destroySurface(Id.Child)])
      await letPass()
      expect(retiredAt(Id.Child)).toBe(-1)
      await catchUp({ [Id.Parent]: [WINDOW_LAYER] })
      await page().until(
        () => page().host.host.surfaceCount === 1,
        () => 'the page to drop the subsurface',
      )
      expect(retiredAt(Id.Child)).toBeGreaterThan(0)
    })

    test('keeps the first frame of the window that opens next', async () => {
      await holdTwo([Id.Parent], drawWindow)
      await page().send(draw(Id.Parent, Id.SmallBuffer), unmap(Id.Parent), [commit(Id.Parent)])
      await ackConfigure(page().gate, Id.ParentXdg)
      await page().send(draw(Id.Parent, Id.TinyBuffer))
      await catchUp({ [Id.Parent]: [layer(Id.Parent, TINY)] })
    })
  })

  test('hears nothing more of a client that is gone', async () => {
    await holdFrame(drawWindow)
    await page().send(draw(Id.Parent, Id.SmallBuffer))
    await page().send(draw(Id.Parent, Id.TinyBuffer))
    await page().gate.disconnect(CLIENT)
    const heard = page().gate.emitted.length
    await catchUp({})
    page().step()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(page().gate.emitted.slice(heard)).toEqual([])
  })

  test('lets the client change to WebGPU before it has shown what waits', async () => {
    await holdFrame(drawWindow)
    await page().send(draw(Id.Parent, Id.SmallBuffer), draw(Id.Parent, Id.TinyBuffer))
    const window = new GpuPainter(page(), Id.Parent)
    await window.bind()
    await page().send(window.draw(320))
    expect(commitsSent()).toHaveLength(1)
    await catchUp({ [Id.Parent]: [layer(Id.Parent, 320)] })
  })

  describe('drawn with WebGPU', () => {
    let window: GpuPainter
    const FIRST = 320
    const SECOND = 321
    const LAST = 322

    beforeEach(async () => {
      window = new GpuPainter(page(), Id.Parent)
      await window.bind()
      page().gpu.hold = true
      await page().send(window.draw(FIRST))
      await page().until(
        () => page().gpu.inFlight === 1,
        () => 'a frame on its way to the screen',
      )
      // What follows this waits.
      await page().send([commit(Id.Parent)])
    })

    const abandoned = () =>
      page().gate.emitted.flatMap((message) =>
        message.type === WorkerOutType.GpuAbandon ? [message.ticket] : [],
      )
    const show = async (size: number) => {
      page().gpu.hold = false
      page().gpu.show()
      await page().shows({ [Id.Parent]: [layer(Id.Parent, size)] })
      await letPass()
      expect(page().host.errors).toEqual([])
    }

    test('never hears of a frame that another one replaced', async () => {
      const callback = FIRST_NEW_ID
      const replaced = window.lastBuffer + 1
      await page().send(window.draw(SECOND, requestFrame(Id.Parent, callback)))
      await page().send(window.draw(LAST))
      expect(abandoned()).toEqual([replaced])
      expect(page().releases(replaced)).toBe(1)
      await show(LAST)
      expect(page().gpu.shown).toEqual(new Set([replaced - 1, replaced + 1]))
      expect(page().releases(replaced)).toBe(1)
      expect(answers(callback)).toBe(1)
    })

    test('never hears of a frame whose window closed', async () => {
      const callback = FIRST_NEW_ID
      await page().send(window.draw(SECOND, requestFrame(Id.Parent, callback)))
      const waiting = window.lastBuffer
      await page().send([window.unbind()], hideWindow)
      await page().until(
        () => answers(callback) === 1,
        () => 'the frame callback',
      )
      page().gpu.show()
      await letPass()
      expect(page().gpu.shown.has(waiting)).toBe(false)
      expect(page().releases(waiting)).toBe(1)
      expect(answers(callback)).toBe(1)
      expect(page().host.host.surfaceCount).toBe(0)
    })

    test('goes on with SHM frames', async () => {
      await page().send(window.draw(SECOND))
      const replaced = window.lastBuffer
      await page().send(drawWindow)
      expect(page().releases(replaced)).toBe(1)
      await show(WIDE)
    })

    test('loses a frame that was read ahead when its binding ends meanwhile', async () => {
      await show(FIRST)
      await holdFrame(drawWindow)
      const callback = FIRST_NEW_ID
      await page().send(window.draw(SECOND, requestFrame(Id.Parent, callback)), [window.unbind()])
      await page().send(draw(Id.Parent, Id.TinyBuffer))
      await catchUp({ [Id.Parent]: [layer(Id.Parent, TINY)] })
      await letPass()
      expect(page().releases(window.lastBuffer)).toBe(1)
      expect(answers(callback)).toBe(1)
    })
  })

  const answers = (callback: number) =>
    page()
      .gate.events(CLIENT)
      .filter((e) => e.objectId === callback && e.opcode === WlCallbackEvent.Done).length

  test('answers the frame callbacks of waiting commits once, and only with a frame', async () => {
    const callbacks = [FIRST_NEW_ID, FIRST_NEW_ID + 1, FIRST_NEW_ID + 2, FIRST_NEW_ID + 3]
    const drawAgain = (callback: number) => [requestFrame(Id.Parent, callback), ...drawWindow]
    await page().send(drawAgain(callbacks[0]!))
    // A hidden tab has no animation frames, but the page and the worker go on.
    for (const callback of callbacks.slice(1)) {
      await page().send(drawAgain(callback))
      await page().host.flush()
    }
    expect(callbacks.map(answers)).toEqual([0, 0, 0, 0])
    await page().until(
      () => callbacks.every((callback) => answers(callback) > 0),
      () => 'the frame callbacks',
    )
    await letPass()
    expect(callbacks.map(answers)).toEqual([1, 1, 1, 1])
  })
})
