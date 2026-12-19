import { beforeEach, describe, expect, test } from 'bun:test'
import { XdgPopupEvent, XdgSurfaceEvent } from '../../../src/compositor/index'
import { PopupLayer } from '../../../src/compositor/popup-layer'
import { FakeDocument } from '../wm/fake-dom'
import { GpuPainter } from './gpu-painter'
import { installPage, layer } from './page-harness'
import {
  ackConfigure,
  ackSerial,
  CLIENT,
  commit,
  draw,
  Id,
  openPopup,
  reposition,
  SMALL,
  TINY,
  WIDE,
} from './worker-client'

const TOKEN = 77
const OTHER_TOKEN = 78
/** A popup is centred on the corner of its window. */
const OPENED_AT = { x: -WIDE / 2, y: -WIDE / 2 }
const movedBy = (x: number, y: number) => ({ x: OPENED_AT.x + x, y: OPENED_AT.y + y })

describe('a popup that is repositioned', () => {
  const page = installPage()

  /** Every event of the popup and its `xdg_surface`. */
  const popupEvents = () =>
    page()
      .gate.events(CLIENT)
      .filter(({ objectId }) => objectId === Id.ChildRole || objectId === Id.ChildXdg)
  const at = () => page().popupAt(Id.Child)
  const shownFrames = () => page().screen()[Id.Child]

  const openWindowAndPopup = async (...beforeCommit: readonly Uint8Array[]) => {
    await page().send(draw(Id.Parent, Id.WideBuffer))
    await page().send(openPopup.slice(0, -1), beforeCommit, openPopup.slice(-1))
    await ackConfigure(page().gate, Id.ChildXdg)
  }
  const drawPopup = async () => {
    await page().send(draw(Id.Child, Id.SmallBuffer))
    await page().until(
      () => shownFrames()?.length === 1,
      () => 'the popup to open',
    )
  }

  describe('once it is open', () => {
    beforeEach(async () => {
      await openWindowAndPopup()
      await drawPopup()
      expect(at()).toEqual(OPENED_AT)
    })

    test('hears its token, its place and then the serial', async () => {
      const before = popupEvents().length
      await page().send(reposition(TOKEN, 30, 20))
      const { x, y } = movedBy(30, 20)
      const [repositioned, configure, surfaceConfigure, ...others] = popupEvents().slice(before)
      expect(others).toEqual([])
      expect(repositioned).toEqual({
        objectId: Id.ChildRole,
        opcode: XdgPopupEvent.Repositioned,
        args: [TOKEN],
      })
      expect(configure).toEqual({
        objectId: Id.ChildRole,
        opcode: XdgPopupEvent.Configure,
        args: [x, y, WIDE, WIDE],
      })
      expect(surfaceConfigure).toMatchObject({
        objectId: Id.ChildXdg,
        opcode: XdgSurfaceEvent.Configure,
      })
    })

    test('moves with the commit that follows its answer', async () => {
      await page().send(reposition(TOKEN, 30, 20), commit(Id.Child))
      page().step()
      expect(at()).toEqual(OPENED_AT)
      await ackConfigure(page().gate, Id.ChildXdg)
      page().step()
      expect(at()).toEqual(OPENED_AT)
      await page().send(commit(Id.Child))
      await page().until(
        () => at()?.x !== OPENED_AT.x,
        () => 'the popup to move',
      )
      expect(at()).toEqual(movedBy(30, 20))
    })

    test('goes where the configure says that it answered', async () => {
      const before = popupEvents().length
      await page().send(reposition(TOKEN, 30, 20), reposition(OTHER_TOKEN, 50, 60))
      const serials = popupEvents()
        .slice(before)
        .flatMap((e) => (e.objectId === Id.ChildXdg ? [e.args[0]!] : []))
      expect(serials).toHaveLength(2)
      for (const [serial, place] of [
        [serials[0]!, movedBy(30, 20)],
        [serials[1]!, movedBy(50, 60)],
      ] as const) {
        await page().send(ackSerial(Id.ChildXdg, serial), commit(Id.Child))
        await page().until(
          () => at()?.x === place.x,
          () => `the popup to be at ${place.x}`,
        )
        expect(at()).toEqual(place)
      }
    })

    test('moves together with the frame that it drew for that', async () => {
      page().gate.hold(TINY)
      await page().send(reposition(TOKEN, 30, 20))
      await ackConfigure(page().gate, Id.ChildXdg)
      await page().send(draw(Id.Child, Id.TinyBuffer))
      await page().gate.reading()
      page().step()
      expect(at()).toEqual(OPENED_AT)
      page().gate.release()
      await page().until(
        () => at()?.x !== OPENED_AT.x,
        () => 'the popup to move',
      )
      expect(at()).toEqual(movedBy(30, 20))
      await page().shows({
        [Id.Parent]: [layer(Id.Parent, WIDE)],
        [Id.Child]: [layer(Id.Child, TINY)],
      })
    })

    test('stays while the frame that it drew for that is lost', async () => {
      const painter = new GpuPainter(page(), Id.Child)
      await painter.bind()
      await page().send(reposition(TOKEN, 30, 20))
      await ackConfigure(page().gate, Id.ChildXdg)
      await page().send(painter.drawUnbound(WIDE), commit(Id.Child))
      page().step()
      expect(at()).toEqual(OPENED_AT)
      expect(shownFrames()).toEqual([layer(Id.Child, SMALL)])
      await painter.bind()
      await page().send(painter.draw(WIDE))
      await page().until(
        () => at()?.x !== OPENED_AT.x,
        () => 'the popup to move',
      )
      expect(at()).toEqual(movedBy(30, 20))
      expect(shownFrames()).toEqual([layer(Id.Child, WIDE)])
    })
  })

  test('before its first commit opens at its new place', async () => {
    await openWindowAndPopup(...reposition(TOKEN, 30, 20))
    const { x, y } = movedBy(30, 20)
    expect(popupEvents().map(({ opcode, args }) => [opcode, args])).toEqual([
      [XdgPopupEvent.Repositioned, [TOKEN]],
      [XdgPopupEvent.Configure, [x, y, WIDE, WIDE]],
      [XdgSurfaceEvent.Configure, [expect.any(Number)]],
    ])
    await drawPopup()
    expect(at()).toEqual(movedBy(30, 20))
  })
})

describe('The popups of a window', () => {
  const WINDOW = 1
  const OTHER_WINDOW = 9

  function openLayer() {
    const originOf = (_: number, surfaceId: number | null) => {
      const { left, top } = layer.getBySurfaceKey(`1:${surfaceId}:1`)?.root.style ?? {}
      return { x: Number.parseInt(left ?? '0', 10), y: Number.parseInt(top ?? '0', 10) }
    }
    const root = new FakeDocument().createElement('div') as unknown as HTMLElement
    const layer = new PopupLayer(root, originOf)
    const open = (surfaceId: number, parentSurfaceId: number, x: number, y: number) =>
      layer.register({
        connectionGen: 1,
        surfaceId,
        surfaceIncarnation: 1,
        popupId: surfaceId,
        parentSurfaceId,
        geometry: { x, y, width: SMALL, height: SMALL },
        grabbed: false,
      })
    return { layer, open }
  }

  test('one that moves takes along the one that opened from it', () => {
    const { layer, open } = openLayer()
    const menu = open(2, WINDOW, 10, 20)
    const submenu = open(3, 2, 5, 6)
    expect(submenu.root.style).toMatchObject({ left: '15px', top: '26px' })
    layer.move(menu, { x: 40, y: 50, width: SMALL, height: SMALL })
    expect(menu.root.style).toMatchObject({ left: '40px', top: '50px' })
    expect(submenu.root.style).toMatchObject({ left: '45px', top: '56px' })
    layer.dispose()
  })

  test('hide while the window is dragged, with those that open meanwhile', () => {
    const { layer, open } = openLayer()
    const menu = open(2, WINDOW, 10, 20)
    const submenu = open(3, 2, 5, 6)
    const other = open(4, OTHER_WINDOW, 0, 0)
    const unmapped = open(5, WINDOW, 0, 0)
    for (const popup of [menu, submenu, other]) layer.markMapped(popup, true)
    const shown = () =>
      Array.from(layer.all()).flatMap(({ surfaceId, root }) => (root.hidden ? [] : [surfaceId]))
    expect(shown()).toEqual([2, 3, 4])
    layer.hideOver({ connectionGen: 1, surfaceId: WINDOW })
    expect(shown()).toEqual([4])
    layer.markMapped(unmapped, true)
    expect(shown()).toEqual([4])
    // The same surface of another client is another window.
    layer.hideOver({ connectionGen: 2, surfaceId: WINDOW })
    expect(shown()).toEqual([2, 3, 4, 5])
    layer.hideOver({ connectionGen: 1, surfaceId: WINDOW })
    layer.markMapped(menu, false)
    layer.hideOver(null)
    expect(shown()).toEqual([3, 4, 5])
    layer.dispose()
  })
})
