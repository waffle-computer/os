import { beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { WlSurfaceRequest } from '../../../src/compositor/index'
import { NO_CONFIGURE, WindowStateKey, WmCommandKind } from '../../../src/wm'
import { installPage, layer, type Page } from './page-harness'
import {
  ackConfigure,
  commit,
  createBuffer,
  destroySurface,
  draw,
  Id,
  leave,
  makeSubsurface,
  openPopup,
  place,
  setDesync,
  setGeometry,
  setSync,
  SMALL,
  surface,
  TINY,
  unmap,
  WIDE,
} from './worker-client'

const MEDIUM = 12
const MediumBuffer = 40

/** The child at (10, 0) in the window, desynchronized. Only what is wider than 6 sticks out. */
const childInWindow = [
  makeSubsurface(Id.ChildSub, Id.Child, Id.Parent),
  place(Id.ChildSub, 10, 0),
  setDesync(Id.ChildSub),
]
const drawWindow = draw(Id.Parent, Id.WideBuffer)
/** The window of 16 by 16 with a child that keeps inside it. */
const drawBoth = [childInWindow, draw(Id.Child, Id.TinyBuffer), drawWindow].flat()

const WINDOW_LAYER = layer(Id.Parent, WIDE)
const child = (width: number) => layer(Id.Child, width, 10, 0)
const square = (size: number) => ({ x: 0, y: 0, width: size, height: size })
const widened = (width: number) => ({ x: 0, y: 0, width, height: WIDE })

/** Every size the window manager is told, with the configure it answers. */
function recordSizes(page: Page) {
  const run = spyOn(page.host.engine, 'run')
  return () =>
    run.mock.calls
      .flatMap(([commands]) => commands)
      .flatMap((command) => (command.kind === WmCommandKind.CommitSize ? [command] : []))
}

describe('a window that never set its geometry', () => {
  const page = installPage()

  beforeEach(async () => {
    await page().send(createBuffer(MediumBuffer, MEDIUM), drawBoth)
    await page().shows({ [Id.Parent]: [WINDOW_LAYER, child(TINY)] })
    expect(page().window(Id.Parent)).toEqual(square(WIDE))
  })

  test('grows with each frame of a desynchronized subsurface, and not before it', async () => {
    const { gate } = page()
    gate.hold(SMALL)
    gate.hold(MEDIUM)
    const sizes = recordSizes(page())
    await page().send(draw(Id.Child, Id.SmallBuffer), draw(Id.Child, MediumBuffer))
    await gate.reading()
    page().step()
    expect(page().window(Id.Parent)).toEqual(square(WIDE))

    gate.release(SMALL)
    await page().shows({ [Id.Parent]: [WINDOW_LAYER, child(SMALL)] })
    expect(page().window(Id.Parent)).toEqual(widened(18))
    await gate.reading()
    page().step()
    expect(page().window(Id.Parent)).toEqual(widened(18))

    gate.release(MEDIUM)
    await page().shows({ [Id.Parent]: [WINDOW_LAYER, child(MEDIUM)] })
    expect(page().window(Id.Parent)).toEqual(widened(22))
    expect(sizes().map(({ width }) => width)).toEqual([18, 22])
  })

  test('does not count a buffer that its subsurface got before it had a role', async () => {
    const { gate } = page()
    gate.hold(SMALL)
    await page().send(
      leave(Id.ChildSub),
      draw(Id.Child, Id.SmallBuffer),
      childInWindow,
      commit(Id.Parent),
    )
    await gate.reading()
    await page().shows({ [Id.Parent]: [WINDOW_LAYER, child(TINY)] })
    expect(page().window(Id.Parent)).toEqual(square(WIDE))
    gate.release()
    await page().shows({ [Id.Parent]: [WINDOW_LAYER, child(SMALL)] })
    expect(page().window(Id.Parent)).toEqual(widened(18))
  })

  test('does not count the frame of an own commit before the window shows it', async () => {
    const { gate } = page()
    gate.hold(WIDE)
    await page().send(drawWindow, draw(Id.Child, Id.SmallBuffer))
    await gate.reading()
    await page().shows({ [Id.Parent]: [WINDOW_LAYER, child(SMALL)] })
    expect(page().window(Id.Parent)).toEqual(widened(18))
    gate.release()
  })

  test('grows with the frame that set_desync lets go', async () => {
    const { gate } = page()
    await page().send(
      makeSubsurface(Id.GrandchildSub, Id.Grandchild, Id.Parent),
      place(Id.GrandchildSub, 0, 14),
      commit(Id.Parent),
      draw(Id.Grandchild, Id.TinyBuffer),
    )
    gate.hold(TINY)
    await page().send(setDesync(Id.GrandchildSub))
    await gate.reading()
    page().step()
    expect(page().window(Id.Parent)).toEqual(square(WIDE))
    gate.release()
    await page().shows({
      [Id.Parent]: [WINDOW_LAYER, child(TINY), layer(Id.Grandchild, TINY, 0, 14)],
    })
    expect(page().window(Id.Parent)).toEqual({ x: 0, y: 0, width: WIDE, height: 18 })
  })

  test('follows what a commit of its subsurface moves below that', async () => {
    const grandchild = (x: number) => layer(Id.Grandchild, TINY, 10 + x, 0)
    await page().send(
      makeSubsurface(Id.GrandchildSub, Id.Grandchild, Id.Child),
      draw(Id.Grandchild, Id.TinyBuffer),
      commit(Id.Child),
    )
    await page().shows({ [Id.Parent]: [WINDOW_LAYER, child(TINY), grandchild(0)] })
    for (const [x, window] of [
      [20, widened(34)],
      [-13, { x: -3, y: 0, width: 19, height: WIDE }],
    ] as const) {
      await page().send(place(Id.GrandchildSub, x, 0), commit(Id.Child))
      await page().shows({ [Id.Parent]: [WINDOW_LAYER, child(TINY), grandchild(x)] })
      expect(page().window(Id.Parent)).toEqual(window)
    }
  })

  const removals = [
    ['its subsurface loses its role', leave(Id.ChildSub)],
    ['the surface of its subsurface is destroyed', destroySurface(Id.Child)],
    ['its subsurface loses its frame', unmap(Id.Child)],
  ] as const
  for (const [what, requests] of removals) {
    test(`shrinks when ${what}`, async () => {
      await page().send(draw(Id.Child, Id.SmallBuffer))
      await page().shows({ [Id.Parent]: [WINDOW_LAYER, child(SMALL)] })
      expect(page().window(Id.Parent)).toEqual(widened(18))
      await page().send(requests)
      await page().shows({ [Id.Parent]: [WINDOW_LAYER] })
      expect(page().window(Id.Parent)).toEqual(square(WIDE))
    })
  }

  test('does not grow with a frame that arrives after its subsurface is gone', async () => {
    const { gate } = page()
    gate.hold(SMALL)
    const sizes = recordSizes(page())
    await page().send(draw(Id.Child, Id.SmallBuffer))
    await gate.reading()
    await page().send(leave(Id.ChildSub))
    gate.release()
    await page().send(drawWindow)
    await page().shows({ [Id.Parent]: [WINDOW_LAYER] })
    expect(page().window(Id.Parent)).toEqual(square(WIDE))
    expect(sizes()).toEqual([])
  })

  test('leaves what the client asked of it waiting while a subsurface commits', async () => {
    await page().send(
      setGeometry(Id.ParentXdg, { x: 1, y: 2, width: 9, height: 8 }),
      draw(Id.Child, Id.SmallBuffer),
    )
    await page().shows({ [Id.Parent]: [WINDOW_LAYER, child(SMALL)] })
    expect(page().window(Id.Parent)).toEqual(widened(18))
    await page().send(commit(Id.Parent))
    const isSet = () => page().window(Id.Parent)?.width === 9
    await page().until(isSet, () => 'the window to be what the client set')
    expect(page().window(Id.Parent)).toEqual({ x: 1, y: 2, width: 9, height: 8 })
  })

  test('answers no configure with a commit of its subsurface', async () => {
    const sizes = recordSizes(page())
    const configure = async (isMaximized: boolean) => {
      const [id] = page().host.mounts.keys()
      const request = { state: WindowStateKey.Maximized, value: isMaximized }
      page().host.engine.run([{ kind: WmCommandKind.StateRequest, id: id!, ...request }])
      page().step()
      await page().send()
      await ackConfigure(page().gate, Id.ParentXdg)
    }
    const answer = async (count: number) => {
      await page().send(drawWindow)
      await page().until(
        () => sizes().length === count,
        () => 'the window to answer its configure',
      )
    }
    await configure(true)
    await answer(1)
    await configure(false)
    await page().send(draw(Id.Child, Id.SmallBuffer))
    await page().shows({ [Id.Parent]: [WINDOW_LAYER, child(SMALL)] })
    await answer(3)

    const [first, byChild, last] = sizes()
    expect(first!.answers).toBeGreaterThan(NO_CONFIGURE)
    expect(byChild).toMatchObject({ width: 18, answers: first!.answers })
    expect(last).toMatchObject({ width: 18 })
    expect(last!.answers).toBeGreaterThan(first!.answers)
  })

  test('changes once for a commit that brings a subsurface along', async () => {
    const sizes = recordSizes(page())
    await page().send(
      setSync(Id.ChildSub),
      draw(Id.Child, Id.SmallBuffer),
      draw(Id.Parent, MediumBuffer),
    )
    await page().shows({ [Id.Parent]: [layer(Id.Parent, MEDIUM), child(SMALL)] })
    expect(sizes()).toMatchObject([{ width: 18, height: MEDIUM }])
  })

  test('follows a commit that changes only the scale of its surface', async () => {
    await page().send(
      leave(Id.ChildSub),
      surface(Id.Parent, WlSurfaceRequest.SetBufferScale, [2]),
      commit(Id.Parent),
    )
    const isHalf = () => page().window(Id.Parent)?.width === WIDE / 2
    await page().until(isHalf, () => 'the window to be half as wide')
    expect(page().window(Id.Parent)).toEqual(square(WIDE / 2))
    expect(page().boxes(Id.Parent)).toMatchObject([{ box: square(WIDE / 2), frameWidth: WIDE }])
  })
})

describe('a window that set its geometry', () => {
  const page = installPage()
  const GEOMETRY = { x: 2, y: 3, width: 10, height: 9 }

  test('keeps it, whatever its subsurfaces do', async () => {
    await page().send(setGeometry(Id.ParentXdg, GEOMETRY), drawBoth)
    await page().shows({ [Id.Parent]: [WINDOW_LAYER, child(TINY)] })
    const sizes = recordSizes(page())
    for (const [requests, layers] of [
      [draw(Id.Child, Id.SmallBuffer), [WINDOW_LAYER, child(SMALL)]],
      [leave(Id.ChildSub), [WINDOW_LAYER]],
      [drawBoth, [WINDOW_LAYER, child(TINY)]],
      [destroySurface(Id.Child), [WINDOW_LAYER]],
    ] as const) {
      await page().send(requests)
      await page().shows({ [Id.Parent]: layers })
      expect(page().window(Id.Parent)).toEqual(GEOMETRY)
    }
    expect(sizes()).toEqual([])
  })
})

describe('a popup that never set its geometry', () => {
  const page = installPage()

  test('follows its subsurfaces', async () => {
    await page().send(drawWindow, openPopup)
    await ackConfigure(page().gate, Id.ChildXdg)
    await page().send(
      makeSubsurface(Id.GrandchildSub, Id.Grandchild, Id.Child),
      place(Id.GrandchildSub, -3, 6),
      setDesync(Id.GrandchildSub),
      draw(Id.Child, Id.SmallBuffer),
      draw(Id.Grandchild, Id.TinyBuffer),
    )
    const popup = layer(Id.Child, SMALL)
    await page().shows({
      [Id.Parent]: [WINDOW_LAYER],
      [Id.Child]: [popup, layer(Id.Grandchild, TINY, -3, 6)],
    })
    expect(page().window(Id.Child)).toEqual({ x: -3, y: 0, width: 11, height: 10 })
    await page().send(leave(Id.GrandchildSub))
    await page().shows({ [Id.Parent]: [WINDOW_LAYER], [Id.Child]: [popup] })
    expect(page().window(Id.Child)).toEqual(square(SMALL))
  })
})
