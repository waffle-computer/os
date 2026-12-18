import { beforeEach, describe, expect, test } from 'bun:test'
import {
  WlSubcompositorError,
  XdgSurfaceError,
  XdgSurfaceEvent,
  XdgToplevelEvent,
} from '../../../src/compositor/index'
import { ResizeEdge, WindowStateKey, WmCommandKind, type WmCommand } from '../../../src/wm'
import { GpuPainter } from './gpu-painter'
import { installPage, layer, type Page } from './page-harness'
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
  makeSubsurface,
  openOther,
  openPopup,
  openWindow,
  setGeometry,
  setMaxSize,
  setMinSize,
  SMALL,
  TINY,
  unmap,
  WIDE,
} from './worker-client'

const FRAME = 320
const GEOMETRY = { x: 10, y: 10, width: 300, height: 300 }
const SMALLER_FRAME = 200
const NEW_ROLE = 60

const square = (size: number) => ({ x: 0, y: 0, width: size, height: size })

/** How many configures the window was sent. */
function configures({ gate }: Page): number {
  const isConfigure = ({ objectId, opcode }: { objectId: number; opcode: number }) =>
    objectId === Id.ParentXdg && opcode === XdgSurfaceEvent.Configure
  return gate.events(CLIENT).filter(isConfigure).length
}

/** The size that the client was last asked for. */
function askedSize({ gate }: Page) {
  const isConfigure = ({ objectId, opcode }: { objectId: number; opcode: number }) =>
    objectId === Id.ParentRole && opcode === XdgToplevelEvent.Configure
  const [width, height] = gate.events(CLIENT).findLast(isConfigure)!.args
  return { width, height }
}

/** Makes the requests, and answers the one configure that they bring. */
async function reopen(page: Page, ...requests: readonly Uint8Array[]): Promise<void> {
  const before = configures(page)
  await page.send(requests)
  expect(configures(page)).toBe(before + 1)
  await ackConfigure(page.gate, Id.ParentXdg)
}

describe('a window whose first WebGPU frame was lost before its commit', () => {
  const page = installPage()
  let window: GpuPainter

  /** To the client that frame shows like any other, so it goes on from there. */
  const loseFirst = async (...state: readonly Uint8Array[]) => {
    window = new GpuPainter(page(), Id.Parent)
    await window.bind()
    await page().send(window.drawUnbound(FRAME, ...state))
    expect(page().screen()).toEqual({})
  }

  test('opens anew once the client has taken that frame away', async () => {
    await loseFirst(setGeometry(Id.ParentXdg, GEOMETRY))
    await page().send(unmap(Id.Parent))
    await reopen(page(), commit(Id.Parent))
    await window.bind()
    await page().send(window.draw(SMALLER_FRAME))
    await page().shows({ [Id.Parent]: [layer(Id.Parent, SMALLER_FRAME)] })
    expect(page().window(Id.Parent)).toEqual(square(SMALLER_FRAME))
  })

  test('takes a window geometry that comes without another frame', async () => {
    await loseFirst()
    await page().send(setGeometry(Id.ParentXdg, GEOMETRY), commit(Id.Parent))
    await window.bind()
    await page().send(window.draw(FRAME))
    await page().shows({ [Id.Parent]: [layer(Id.Parent, FRAME)] })
    expect(page().window(Id.Parent)).toEqual(GEOMETRY)
  })
})

describe('a window with a new role object on the same xdg_surface', () => {
  const page = installPage()

  beforeEach(async () => {
    await page().send(draw(Id.Parent, Id.WideBuffer))
    await page().shows({ [Id.Parent]: [layer(Id.Parent, WIDE)] })
  })

  const commitsBetween = [
    { name: 'a commit that took its frame away', requests: unmap(Id.Parent) },
    { name: 'no commit', requests: [] },
  ]
  test.each(commitsBetween)('opens after $name', async ({ requests }) => {
    await page().send(destroyToplevel(Id.ParentRole), requests)
    await reopen(page(), getToplevel(Id.ParentXdg, NEW_ROLE), commit(Id.Parent))
    expect(page().screen()).toEqual({})
    await page().send(draw(Id.Parent, Id.SmallBuffer))
    await page().shows({ [Id.Parent]: [layer(Id.Parent, SMALL)] })
  })
})

describe('a window that is asked for something new', () => {
  const page = installPage()

  test('takes the size limits of the client with its next commit', async () => {
    // Without a minimum of its own, the window gets one that is larger than these frames.
    await page().send(setMinSize(Id.ParentRole, 1, 1), draw(Id.Parent, Id.WideBuffer))
    await page().shows({ [Id.Parent]: [layer(Id.Parent, WIDE)] })
    page().step()
    await page().send()
    // The client agrees to the focus that its window opened with, so nothing holds back the next one.
    await ackConfigure(page().gate, Id.ParentXdg)
    const before = page().gate.events(CLIENT).length
    const widths = () =>
      page()
        .gate.events(CLIENT)
        .slice(before)
        .filter((e) => e.objectId === Id.ParentRole && e.opcode === XdgToplevelEvent.Configure)
        .map((e) => e.args[0])
    await page().send(setMaxSize(Id.ParentRole, TINY, TINY))
    page().step()
    await page().send(setMaxSize(Id.ParentRole, SMALL, SMALL))
    page().step()
    await page().send()
    expect(widths()).toEqual([])
    await page().send(commit(Id.Parent))
    page().step()
    await page().send()
    expect(widths()).toEqual([SMALL])
  })
})

describe('a window that commits without a frame once it has agreed to a configure', () => {
  const page = installPage()
  const SIZE = 400
  const WIDER = 500
  const FILLING = 700
  let painter: GpuPainter
  let agreed: number

  const id = () => Array.from(page().host.mounts.keys())[0]!
  const run = (...commands: readonly WmCommand[]) => page().host.engine.run(commands)
  const rect = () => page().host.engine.frame.get().windows.get(id())!.rect
  const maximize = (value: boolean) =>
    run({ kind: WmCommandKind.StateRequest, id: id(), state: WindowStateKey.Maximized, value })
  const dragLeftEdge = (dx: number) =>
    run(
      { kind: WmCommandKind.BeginResize, id: id(), edge: ResizeEdge.Left },
      { kind: WmCommandKind.PointerDelta, dx, dy: 0 },
      { kind: WmCommandKind.EndInteraction },
    )

  /** Agrees to every configure that is on its way, each with a commit that brings no frame. */
  const agree = async () => {
    page().step()
    await page().send()
    while (configures(page()) > agreed) {
      agreed = configures(page())
      await ackConfigure(page().gate, Id.ParentXdg)
      await page().send(commit(Id.Parent))
      page().step()
      await page().send()
    }
  }

  const drawAt = async (size: number) => {
    await painter.bind()
    await page().send(painter.draw(size))
    await page().until(
      () => page().screen()[Id.Parent]?.[0] === layer(Id.Parent, size),
      () => `the window to show its frame of ${size}`,
    )
  }

  const focusAnotherWindow = async () => {
    await page().send(openOther)
    await ackConfigure(page().gate, Id.OtherXdg)
    await page().send(draw(Id.Other, Id.WideBuffer))
    await page().until(
      () => Id.Other in page().screen(),
      () => 'the other window to open',
    )
    expect(page().host.engine.focusedId).not.toBe(id())
  }

  beforeEach(async () => {
    agreed = configures(page())
    painter = new GpuPainter(page(), Id.Parent)
    await drawAt(SIZE)
    await agree()
  })

  test('keeps its right edge where it was when its left one is dragged', async () => {
    const { x } = rect()
    dragLeftEdge(SIZE - WIDER)
    await agree()
    expect(askedSize(page())).toEqual({ width: WIDER, height: SIZE })
    await drawAt(WIDER)
    expect(rect()).toMatchObject({ x: x + SIZE - WIDER, width: WIDER })
  })

  test('keeps its right edge also when its window geometry comes ahead of its frame', async () => {
    const SHADOW = 20
    const withShadow = (width: number) => ({ x: SHADOW, y: SHADOW, width, height: SIZE })
    const drawWithShadow = async (width: number) => {
      await painter.bind()
      const geometry = setGeometry(Id.ParentXdg, withShadow(width))
      await page().send(geometry, painter.draw(width + 2 * SHADOW))
      await page().until(
        () => rect().width === width,
        () => `the window to be ${width} wide`,
      )
    }
    await drawWithShadow(SIZE)
    await agree()
    const { x } = rect()
    dragLeftEdge(SIZE - WIDER)
    page().step()
    await page().send()
    await ackConfigure(page().gate, Id.ParentXdg)
    await page().send(setGeometry(Id.ParentXdg, withShadow(WIDER)), commit(Id.Parent))
    await drawWithShadow(WIDER)
    expect(rect()).toMatchObject({ x: x + SIZE - WIDER, width: WIDER })
  })

  test('is not asked for its maximized size again before it draws at the old one', async () => {
    maximize(true)
    await agree()
    await drawAt(FILLING)
    maximize(false)
    await agree()
    const before = configures(page())
    await focusAnotherWindow()
    await agree()
    expect(configures(page())).toBe(before + 1)
    expect(askedSize(page())).toEqual({ width: SIZE, height: SIZE })
  })

  test('hears of everything that follows, and keeps its size with its next frame', async () => {
    const { x } = rect()
    const refused = { width: WIDER, height: SIZE }
    dragLeftEdge(SIZE - WIDER)
    await agree()
    expect(askedSize(page())).toEqual(refused)
    maximize(true)
    await agree()
    expect(askedSize(page()).width).toBeGreaterThan(WIDER)
    maximize(false)
    await agree()
    expect(askedSize(page())).toEqual(refused)
    await focusAnotherWindow()
    await agree()
    await drawAt(SIZE)
    run({ kind: WmCommandKind.Focus, id: id() })
    await agree()
    expect(askedSize(page())).toEqual({ width: SIZE, height: SIZE })
    expect(rect()).toMatchObject({ x, width: SIZE })
  })
})

describe('a window that makes way for a new one with the same id', () => {
  const page = installPage()
  const id = () => Array.from(page().host.mounts.keys())[0]!
  const run = (command: WmCommand) => page().host.engine.run([command])
  const close = () => run({ kind: WmCommandKind.Close, id: id() })
  const eventsOf = (objectId: number, opcode: number) =>
    page()
      .gate.events(CLIENT)
      .filter((e) => e.objectId === objectId && e.opcode === opcode).length
  const closes = () => eventsOf(Id.ParentRole, XdgToplevelEvent.Close)
  const asks = () => eventsOf(Id.ParentRole, XdgToplevelEvent.Configure)

  const settle = async () => {
    page().step()
    await page().send()
  }

  const drawWindow = async () => {
    await page().send(draw(Id.Parent, Id.WideBuffer))
    await page().shows({ [Id.Parent]: [layer(Id.Parent, WIDE)] })
    await settle()
  }

  const replacements = [
    { on: 'the same xdg_toplevel', requests: unmap(Id.Parent).concat(commit(Id.Parent)) },
    {
      on: 'the same surface',
      requests: [
        destroyToplevel(Id.ParentRole),
        getToplevel(Id.ParentXdg, Id.ParentRole),
        commit(Id.Parent),
      ],
    },
    {
      on: 'a new surface',
      requests: [
        destroyToplevel(Id.ParentRole),
        destroyXdgSurface(Id.ParentXdg),
        destroySurface(Id.Parent),
        createSurface(Id.Parent),
        ...openWindow,
      ],
    },
  ]

  beforeEach(drawWindow)

  test.each(replacements)('leaves it no close request, on $on', async ({ requests }) => {
    close()
    await page().send(requests)
    await settle()
    expect(closes()).toBe(0)
    await ackConfigure(page().gate, Id.ParentXdg)
    await drawWindow()
    close()
    await settle()
    expect(closes()).toBe(1)
  })

  test.each(replacements)('leaves it no configure, on $on', async ({ requests }) => {
    const state = WindowStateKey.Maximized
    await ackConfigure(page().gate, Id.ParentXdg)
    run({ kind: WmCommandKind.StateRequest, id: id(), state, value: true })
    const before = asks()
    await page().send(requests)
    await settle()
    await ackConfigure(page().gate, Id.ParentXdg)
    expect(asks()).toBe(before + 1)
    expect(askedSize(page())).toEqual({ width: 0, height: 0 })
  })
})

describe('an xdg_surface', () => {
  const page = installPage()
  const fail = (...requests: readonly Uint8Array[]) => page().gate.fail(CLIENT, requests)

  test('keeps its surface from becoming a subsurface', async () => {
    const error = await fail(
      getXdgSurface(Id.ChildXdg, Id.Child),
      makeSubsurface(Id.ChildSub, Id.Child, Id.Parent),
    )
    expect(error).toEqual({ objectId: Id.Subcompositor, code: WlSubcompositorError.BadSurface })
  })

  test('is not destroyed before its window', async () => {
    const error = await fail(destroyXdgSurface(Id.ParentXdg))
    expect(error).toEqual({ objectId: Id.ParentXdg, code: XdgSurfaceError.DefunctRoleObject })
  })

  test('is not destroyed before its popup', async () => {
    const error = await fail(...openPopup, destroyXdgSurface(Id.ChildXdg))
    expect(error).toEqual({ objectId: Id.ChildXdg, code: XdgSurfaceError.DefunctRoleObject })
  })
})
