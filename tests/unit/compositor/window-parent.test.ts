import { beforeEach, describe, expect, test } from 'bun:test'
import { InterfaceName, XdgToplevelError, XdgToplevelRequest } from '../../../src/compositor/index'
import { encodeWaylandReq } from '../../wayland-helpers'
import { installPage } from './page-harness'
import {
  ackConfigure,
  CLIENT,
  commit,
  createSurface,
  draw,
  getToplevel,
  getXdgSurface,
  hideWindow,
  Id,
  openOther,
  openWindow,
  unmap,
} from './worker-client'

/** A window that opens from the dialog of another. */
const Third = { Surface: 60, Xdg: 61, Role: 62 } as const

const setParent = (role: number, parentRole: number) =>
  encodeWaylandReq(role, InterfaceName.XdgToplevel, XdgToplevelRequest.SetParent, [parentRole])
const setTitle = (role: number, title: string) =>
  encodeWaylandReq(role, InterfaceName.XdgToplevel, XdgToplevelRequest.SetTitle, [title])

describe('a window that belongs to another', () => {
  const page = installPage()
  const idOf = (surface: number) =>
    Array.from(page().host.mounts).find(
      ([, { dataset }]) => dataset.surface === String(surface),
    )![0]
  const open = async (surface: number, xdg: number, ...requests: readonly Uint8Array[]) => {
    await page().send(requests)
    await ackConfigure(page().gate, xdg)
    await page().send(draw(surface, Id.SmallBuffer))
  }
  const openThird = () =>
    open(
      Third.Surface,
      Third.Xdg,
      createSurface(Third.Surface),
      getXdgSurface(Third.Xdg, Third.Surface),
      getToplevel(Third.Xdg, Third.Role),
      setParent(Third.Role, Id.OtherRole),
      commit(Third.Surface),
    )

  /** The surface of the window that it belongs to. `NaN` stands for one that has closed. */
  const parentOf = (surface: number) => {
    const { parentId } = page().host.engine.get(idOf(surface))!
    return parentId === null ? null : Number(page().host.mounts.get(parentId)?.dataset.surface)
  }

  beforeEach(async () => {
    await page().send(draw(Id.Parent, Id.WideBuffer))
    await open(Id.Other, Id.OtherXdg, ...openOther)
    await page().send(setParent(Id.OtherRole, Id.ParentRole))
    expect(parentOf(Id.Other)).toBe(Id.Parent)
  })

  const CLOSINGS = [
    ['its client makes anew with the same ids', hideWindow.concat(openWindow)],
    ['its client unmaps and maps again', unmap(Id.Parent).concat(commit(Id.Parent))],
  ] as const

  describe.each(CLOSINGS)('that %s', (_, reopen) => {
    beforeEach(() => open(Id.Parent, Id.ParentXdg, ...reopen))

    test('belongs to none from then on', async () => {
      expect(parentOf(Id.Other)).toBeNull()
      await page().send(setTitle(Id.OtherRole, 'renamed'))
      expect(page().host.engine.get(idOf(Id.Other))!.title).toBe('renamed')
      expect(parentOf(Id.Other)).toBeNull()
    })

    test('belongs to the new one once its client says so', async () => {
      await page().send(setParent(Id.OtherRole, Id.ParentRole))
      expect(parentOf(Id.Other)).toBe(Id.Parent)
    })
  })

  test("belongs to its parent's own parent once that closes", async () => {
    await openThird()
    expect(parentOf(Third.Surface)).toBe(Id.Other)
    await page().send(unmap(Id.Other))
    expect(parentOf(Third.Surface)).toBe(Id.Parent)
  })

  test('can become the parent of its former parent after reopening', async () => {
    await open(Id.Other, Id.OtherXdg, ...unmap(Id.Other), commit(Id.Other))
    await page().send(setParent(Id.ParentRole, Id.OtherRole), setTitle(Id.ParentRole, 'child'))
    expect(parentOf(Id.Other)).toBeNull()
    expect(parentOf(Id.Parent)).toBe(Id.Other)
    expect(page().host.engine.get(idOf(Id.Parent))!.title).toBe('child')
  })

  test('can name a configured window as its child before that window draws', async () => {
    await page().send(
      createSurface(Third.Surface),
      getXdgSurface(Third.Xdg, Third.Surface),
      getToplevel(Third.Xdg, Third.Role),
      commit(Third.Surface),
      setParent(Id.OtherRole, Third.Role),
      setParent(Third.Role, Id.OtherRole),
    )
    await ackConfigure(page().gate, Third.Xdg)
    await page().send(draw(Third.Surface, Id.SmallBuffer), setTitle(Third.Role, 'child'))
    expect(parentOf(Id.Other)).toBeNull()
    expect(parentOf(Third.Surface)).toBe(Id.Other)
    expect(page().host.engine.get(idOf(Third.Surface))!.title).toBe('child')
  })

  test('belongs to none if the other is not open yet', async () => {
    await page().send(
      createSurface(Third.Surface),
      getXdgSurface(Third.Xdg, Third.Surface),
      getToplevel(Third.Xdg, Third.Role),
      setParent(Id.OtherRole, Third.Role),
    )
    expect(parentOf(Id.Other)).toBeNull()
  })

  test('never belongs to itself', async () => {
    const error = await page().gate.fail(CLIENT, [setParent(Id.OtherRole, Id.OtherRole)])
    expect(error).toEqual({ objectId: Id.OtherRole, code: XdgToplevelError.InvalidParent })
  })

  test('never belongs to one that belongs to it', async () => {
    await openThird()
    const error = await page().gate.fail(CLIENT, [setParent(Id.ParentRole, Third.Role)])
    expect(error).toEqual({ objectId: Id.ParentRole, code: XdgToplevelError.InvalidParent })
  })
})
