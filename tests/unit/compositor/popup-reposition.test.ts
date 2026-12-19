import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { XdgPopupEvent, XdgSurfaceEvent } from '../../../src/compositor/index'
import { PopupLayer } from '../../../src/compositor/popup-layer'
import { surfaceKey } from '../../../src/compositor/surface-turns'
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

describe('the popups on a page', () => {
  const WINDOW = { surfaceId: 1, surfaceIncarnation: 1 }
  const OTHER_WINDOW = { surfaceId: 9, surfaceIncarnation: 1 }
  const MENU = { surfaceId: 2, surfaceIncarnation: 1 }
  const SUBMENU = { surfaceId: 3, surfaceIncarnation: 1 }
  let popups: PopupLayer
  let dragged: string | null

  beforeEach(() => {
    const root = new FakeDocument().createElement('div') as unknown as HTMLElement
    const area = { width: 1280, height: 720 }
    dragged = null
    popups = new PopupLayer(root, area, {
      windowPlace: (windowKey) => ({
        now: { x: 100, y: 200 },
        atRest: { x: 100, y: 200 },
        isShown: windowKey !== dragged,
      }),
      tell: () => {},
    })
  })
  afterEach(() => popups.dispose())

  const open = (surface: typeof WINDOW, parent: typeof WINDOW, x: number, y: number) => {
    const popup = popups.register({
      connectionGen: 1,
      ...surface,
      popupId: 10 + surface.surfaceId,
      popupIncarnation: 1,
      parentSurfaceId: parent.surfaceId,
      parentSurfaceIncarnation: parent.surfaceIncarnation,
      grabbed: false,
    })
    popups.move(popup, { x, y, width: SMALL, height: SMALL })
    popups.markMapped(popup, true)
    return popup
  }

  test('take along those that opened from them', () => {
    const menu = open(MENU, WINDOW, 10, 20)
    const submenu = open(SUBMENU, MENU, 5, 6)
    expect(menu.root.style).toMatchObject({ left: '110px', top: '220px' })
    expect(submenu.root.style).toMatchObject({ left: '115px', top: '226px' })
    popups.move(menu, { x: 40, y: 50, width: SMALL, height: SMALL })
    expect(menu.root.style).toMatchObject({ left: '140px', top: '250px' })
    expect(submenu.root.style).toMatchObject({ left: '145px', top: '256px' })
  })

  test('tell their window from a later popup with the same surface id', () => {
    const menu = open(MENU, WINDOW, 10, 20)
    const submenu = open({ ...WINDOW, surfaceIncarnation: 2 }, MENU, 5, 6)
    popups.repositionAll()
    expect(menu.root.style).toMatchObject({ left: '110px', top: '220px' })
    expect(submenu.root.style).toMatchObject({ left: '115px', top: '226px' })
  })

  test('hide while their window is dragged, with those that open or close meanwhile', () => {
    const drag = (window: typeof WINDOW | null) => {
      dragged = window && surfaceKey(1, window.surfaceId, window.surfaceIncarnation)
      popups.repositionAll()
    }
    const shown = () =>
      Array.from(popups.all()).flatMap(({ surfaceId, root }) => (root.hidden ? [] : [surfaceId]))
    const menu = open(MENU, WINDOW, 10, 20)
    open(SUBMENU, MENU, 5, 6)
    open({ surfaceId: 4, surfaceIncarnation: 1 }, OTHER_WINDOW, 0, 0)
    expect(shown()).toEqual([2, 3, 4])
    drag(WINDOW)
    expect(shown()).toEqual([4])
    open({ surfaceId: 5, surfaceIncarnation: 1 }, WINDOW, 0, 0)
    expect(shown()).toEqual([4])
    drag(null)
    expect(shown()).toEqual([2, 3, 4, 5])
    drag(WINDOW)
    popups.markMapped(menu, false)
    drag(null)
    // A submenu has no place without its menu.
    expect(shown()).toEqual([4, 5])
  })
})
