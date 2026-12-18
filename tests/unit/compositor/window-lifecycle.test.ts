import { beforeEach, describe, expect, test } from 'bun:test'
import {
  WlSubcompositorError,
  WorkerOutType,
  XdgSurfaceError,
  XdgSurfaceEvent,
  XdgToplevelEvent,
} from '../../../src/compositor/index'
import { GpuPainter } from './gpu-painter'
import { installPage, layer, recordSizes, type Page } from './page-harness'
import {
  ackConfigure,
  CLIENT,
  commit,
  destroyToplevel,
  destroyXdgSurface,
  draw,
  getToplevel,
  getXdgSurface,
  Id,
  makeSubsurface,
  openPopup,
  setGeometry,
  setMaxSize,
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
    await page().shows({ [Id.Parent]: [layer(Id.Parent, 8)] })
  })
})

describe('a window that is asked for something new', () => {
  const page = installPage()

  test('has answered once it commits, also without a new frame', async () => {
    await page().send(draw(Id.Parent, Id.WideBuffer))
    await page().shows({ [Id.Parent]: [layer(Id.Parent, WIDE)] })
    const sizes = recordSizes(page())
    await page().maximize(true)
    expect(sizes()).toEqual([])
    await page().send(commit(Id.Parent))
    await page().until(
      () => sizes().length > 0,
      () => 'the window to answer its configure',
    )
    expect(sizes()).toMatchObject([{ width: WIDE, height: WIDE }])
  })

  test('takes the size limits of the client with its next commit', async () => {
    const window = new GpuPainter(page(), Id.Parent)
    await window.bind()
    await page().send(window.draw(FRAME))
    await page().shows({ [Id.Parent]: [layer(Id.Parent, FRAME)] })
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
    await page().send(setMaxSize(Id.ParentRole, SMALLER_FRAME, SMALLER_FRAME))
    page().step()
    await page().send(setMaxSize(Id.ParentRole, 250, 250))
    page().step()
    await page().send()
    expect(widths()).toEqual([])
    await page().send(commit(Id.Parent))
    page().step()
    await page().send()
    expect(widths()).toEqual([250])
    const limits = page().gate.emitted.flatMap((message) =>
      message.type === WorkerOutType.ToplevelUpdated ? [message.snapshot.maxWidth] : [],
    )
    expect(limits).toEqual([250])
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
