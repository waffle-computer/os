import { beforeEach, describe, expect, test } from 'bun:test'
import { WlSurfaceRequest } from '../../../src/compositor/index'
import { installPage, layer } from './page-harness'
import {
  commit,
  createBuffer,
  createSurface,
  destroyBuffer,
  destroySurface,
  draw,
  Id,
  leave,
  makeSubsurface,
  place,
  setDesync,
  setScale,
  SMALL,
  surface,
  TINY,
  WIDE,
} from './worker-client'

const CHILD_X = 10
const childInWindow = [
  makeSubsurface(Id.ChildSub, Id.Child, Id.Parent),
  place(Id.ChildSub, CHILD_X, 0),
  setDesync(Id.ChildSub),
]
const square = (size: number) => ({ x: 0, y: 0, width: size, height: size })
const WINDOW_LAYER = layer(Id.Parent, WIDE)
const CHILD_LAYER = layer(Id.Child, SMALL, CHILD_X)

describe('a subsurface that loses its role while its buffer is read', () => {
  const page = installPage()

  beforeEach(async () => {
    const { gate } = page()
    await page().send(childInWindow, draw(Id.Parent, Id.WideBuffer))
    await page().shows({ [Id.Parent]: [WINDOW_LAYER] })
    gate.hold(SMALL)
    await page().send(draw(Id.Child, Id.SmallBuffer))
    await gate.reading()
  })

  /** The read ends, and the surface gets its role and its place back. */
  async function readAndReturn(): Promise<void> {
    page().gate.release()
    await page().until(
      () => page().host.display.visible.size === 2,
      () => 'the frame to arrive',
    )
    await page().send(childInWindow, commit(Id.Parent))
    await page().shows({ [Id.Parent]: [WINDOW_LAYER, CHILD_LAYER] })
    await page().send()
  }

  const expectHalfSize = () => {
    expect(page().boxes(Id.Parent)).toMatchObject([
      { box: square(WIDE) },
      { box: { x: CHILD_X, y: 0, width: SMALL / 2, height: SMALL / 2 } },
    ])
    expect(page().window(Id.Parent)).toEqual(square(WIDE))
  }

  test('comes back at the size of a commit that brought no buffer', async () => {
    await page().send(leave(Id.ChildSub), setScale(Id.Child, 2), commit(Id.Child))
    await readAndReturn()
    expectHalfSize()
  })

  test('comes back at the size of a commit that attached the same buffer again', async () => {
    await page().send(
      leave(Id.ChildSub),
      surface(Id.Child, WlSurfaceRequest.Attach, [Id.SmallBuffer, 0, 0]),
      setScale(Id.Child, 2),
      commit(Id.Child),
    )
    await readAndReturn()
    await page().until(
      () => page().window(Id.Parent)?.width === WIDE,
      () => 'the size of the second frame',
    )
    expectHalfSize()
  })

  test('shows the first frame of a new surface with the same id', async () => {
    await page().send(
      leave(Id.ChildSub),
      destroySurface(Id.Child),
      createSurface(Id.Child),
      draw(Id.Child, Id.SmallBuffer),
    )
    page().gate.release()
    await page().send(draw(Id.Parent, Id.TinyBuffer))
    await page().shows({ [Id.Parent]: [layer(Id.Parent, TINY)] })
    await page().send(childInWindow, commit(Id.Parent))
    await page().shows({ [Id.Parent]: [layer(Id.Parent, TINY), CHILD_LAYER] })
  })
})

describe('a buffer that a subsurface holds', () => {
  const page = installPage()

  test('is read for its own sake, also when another one has its id by then', async () => {
    await page().send(
      makeSubsurface(Id.ChildSub, Id.Child, Id.Parent),
      place(Id.ChildSub, CHILD_X, 0),
      draw(Id.Child, Id.SmallBuffer),
      destroyBuffer(Id.SmallBuffer),
      createBuffer(Id.SmallBuffer, TINY),
      draw(Id.Parent, Id.WideBuffer),
    )
    await page().shows({ [Id.Parent]: [WINDOW_LAYER, CHILD_LAYER] })
    await page().send()
    expect(page().releases(Id.WideBuffer)).toBe(1)
    expect(page().releases(Id.SmallBuffer)).toBe(0)
  })
})
