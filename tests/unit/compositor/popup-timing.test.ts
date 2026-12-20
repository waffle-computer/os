import { beforeEach, describe, expect, test } from 'bun:test'
import { WorkerOutType, XdgPopupEvent, type WorkerOutMessage } from '../../../src/compositor/index'
import type { FakeElement } from '../wm/fake-dom'
import { GpuPainter } from './gpu-painter'
import { installPage, layer } from './page-harness'
import {
  eventsOf,
  IN_THE_MIDDLE,
  MAY_SLIDE,
  OPENED_AT,
  openSlidingPopup,
  openSubmenu,
  PAGE,
  REACTIVE,
  Submenu,
  toldPlaces,
} from './popup-client'
import {
  ackConfigure,
  CLIENT,
  destroySurface,
  destroyToplevel,
  destroyXdgSurface,
  draw,
  Id,
  openPopupBy,
  reposition,
  SMALL,
  WIDE,
} from './worker-client'

/** Close to the lower right corner, where a popup has to slide. */
const NEAR_CORNER = { x: PAGE.width - 5, y: PAGE.height - 3 }
const drawWindow = draw(Id.Parent, Id.WideBuffer)
const drawMenu = draw(Id.Child, Id.SmallBuffer)

describe('a popup that its client opens', () => {
  const page = installPage()

  const toldOf = (role: number) => () => toldPlaces(page(), role).length > 0
  const told = (role: number = Id.ChildRole) =>
    page().until(toldOf(role), () => `the client to hear where popup ${role} goes`)
  const windowElement = () =>
    Array.from(page().host.mounts.values())[0] as unknown as FakeElement | undefined

  beforeEach(() => {
    page().host.windowsAt = IN_THE_MIDDLE
  })

  describe('along with the first frame of its window', () => {
    /** The client asks before its frame is on screen, and hears nothing until then. */
    const askEarly = async (...requests: readonly (readonly Uint8Array[])[]) => {
      page().host.display.hold = true
      await page().send(drawWindow, openSlidingPopup, ...requests)
      expect(toldPlaces(page())).toEqual([])
      page().letGo()
      await told()
    }

    test('waits for the place of the window', async () => {
      await askEarly()
      expect(toldPlaces(page())).toEqual([OPENED_AT])
    })

    test('goes where its client asked last', async () => {
      await askEarly(reposition(1, 30, 20), reposition(2, 40, 60))
      // The initial configure can arrive before either requested placement.
      await page().until(
        () => toldPlaces(page()).length >= 3,
        () => 'both popup repositions',
      )
      const { x, y } = OPENED_AT
      expect(toldPlaces(page()).at(-1)).toEqual({ x: x + 40, y: y + 60 })
      expect(eventsOf(page(), Id.ChildRole, XdgPopupEvent.Repositioned)).toEqual([[1], [2]])
    })

    test('has its place once the page is hidden, which may show no frame for long', async () => {
      page().host.display.hold = true
      await page().send(drawWindow, openSlidingPopup)
      expect(toldPlaces(page())).toEqual([])
      page().setHidden(true)
      await page().send(openSubmenu(Id.ChildXdg))
      expect(toldPlaces(page())).toEqual([OPENED_AT])
      expect(toldPlaces(page(), Submenu.Role)).toEqual([OPENED_AT])
      page().setHidden(false)
      page().letGo()
      await page().shows({ [Id.Parent]: [layer(Id.Parent, WIDE)] })
    })

    test('goes if the window closes before that', async () => {
      page().host.display.hold = true
      await page().send(drawWindow, openSlidingPopup)
      await page().send(
        destroyToplevel(Id.ParentRole),
        destroyXdgSurface(Id.ParentXdg),
        destroySurface(Id.Parent),
      )
      expect(eventsOf(page(), Id.ChildRole, XdgPopupEvent.PopupDone)).toHaveLength(1)
      page().letGo()
      page().step()
      await page().send()
      expect(toldPlaces(page())).toEqual([])
      expect(page().host.host.popupCount).toBe(0)
      expect(page().host.errors).toEqual([])
    })

    test('goes if the client exits before that', async () => {
      page().host.display.hold = true
      await page().send(drawWindow, openSlidingPopup)
      await page().gate.disconnect(CLIENT)
      page().letGo()
      page().step()
      const isRequest = ({ type }: WorkerOutMessage) =>
        type === WorkerOutType.PopupPlacementRequested
      expect(page().gate.emitted.filter(isRequest)).toEqual([])
      expect(page().host.host.popupCount).toBe(0)
      expect(page().host.host.surfaceCount).toBe(0)
      expect(page().host.errors).toEqual([])
    })

    test('hears of a menu first that it opened from', async () => {
      page().host.windowsAt = NEAR_CORNER
      await askEarly(openSubmenu(Id.ChildXdg))
      // The menu slides back until it ends with the page, and from there its submenu fits.
      expect(toldPlaces(page())).toEqual([{ x: 5 - WIDE, y: 3 - WIDE }])
      expect(toldPlaces(page(), Submenu.Role)).toEqual([OPENED_AT])
    })
  })

  test('is placed by where its window comes to rest, however that is drawn now', async () => {
    page().host.windowDrift = { x: -IN_THE_MIDDLE.x, y: PAGE.height }
    await page().send(drawWindow)
    await page().shows({ [Id.Parent]: [layer(Id.Parent, WIDE)] })
    await page().send(openSlidingPopup)
    expect(toldPlaces(page())).toEqual([OPENED_AT])
  })

  describe('before its client draws what it opens from', () => {
    const answer = async (surface: number, xdg: number) => {
      await ackConfigure(page().gate, xdg)
      await page().send(draw(surface, Id.SmallBuffer))
    }
    const WINDOW = { [Id.Parent]: [layer(Id.Parent, WIDE)] }
    const MENU = { [Id.Child]: [layer(Id.Child, SMALL)] }
    const SUBMENU = { [Submenu.Surface]: [layer(Submenu.Surface, SMALL)] }

    beforeEach(() => {
      // Wherever the window goes, the popups would have to slide.
      page().host.windowsAt = { x: 0, y: 0 }
    })

    test('has its place at once, and shows with the window', async () => {
      await page().send(openSlidingPopup)
      expect(toldPlaces(page())).toEqual([OPENED_AT])
      await answer(Id.Child, Id.ChildXdg)
      page().step()
      expect(page().screen()).toEqual({})
      await page().send(drawWindow)
      await page().shows({ ...WINDOW, ...MENU })
      expect(page().popupAt(Id.Child)).toEqual(OPENED_AT)
    })

    test('has it corrected once the window opens, if it is reactive', async () => {
      await page().send(openPopupBy(MAY_SLIDE, REACTIVE))
      expect(toldPlaces(page())).toEqual([OPENED_AT])
      await page().send(drawWindow)
      await page().shows(WINDOW)
      await page().send()
      expect(toldPlaces(page())).toEqual([OPENED_AT, { x: 0, y: 0 }])
    })

    test('counts from where its menu goes', async () => {
      await page().send(drawWindow)
      await page().shows(WINDOW)
      await page().send(openSlidingPopup, openSubmenu(Id.ChildXdg))
      expect(toldPlaces(page())).toEqual([{ x: 0, y: 0 }])
      expect(toldPlaces(page(), Submenu.Role)).toEqual([{ x: 0, y: 0 }])
      await answer(Submenu.Surface, Submenu.Xdg)
      page().step()
      expect(page().screen()).toEqual(WINDOW)
      await answer(Id.Child, Id.ChildXdg)
      await page().shows({ ...WINDOW, ...MENU, ...SUBMENU })
    })

    test('has its place when the first frame of the window is lost', async () => {
      const window = new GpuPainter(page(), Id.Parent)
      await window.bind()
      page().gpu.hold = true
      await page().send(window.draw(WIDE), openSlidingPopup)
      expect(toldPlaces(page())).toEqual([])
      const isTold = () => {
        page().gpu.revokeAccess()
        return toldOf(Id.ChildRole)()
      }
      await page().until(isTold, () => 'the client to hear where the popup goes')
      expect(page().window(Id.Parent)).toBeNull()
      await page().send(openSubmenu(Id.ChildXdg))
      expect(toldPlaces(page())).toEqual([OPENED_AT])
      expect(toldPlaces(page(), Submenu.Role)).toEqual([OPENED_AT])
      await page().send(drawWindow)
      await page().shows(WINDOW)
    })

    test('goes with the window', async () => {
      await page().send(openSlidingPopup, destroySurface(Id.Parent))
      expect(eventsOf(page(), Id.ChildRole, XdgPopupEvent.PopupDone)).toHaveLength(1)
      expect(page().host.host.popupCount).toBe(0)
    })
  })

  describe('in an app that another one covers', () => {
    const WINDOW = { [Id.Parent]: [layer(Id.Parent, WIDE)] }
    const BOTH = { ...WINDOW, [Id.Child]: [layer(Id.Child, SMALL)] }
    const SUBMENU_TOO = { ...BOTH, [Submenu.Surface]: [layer(Submenu.Surface, SMALL)] }

    const cover = (covered: boolean) => {
      windowElement()!.parentElement!.hidden = covered
      page().host.host.handleLayoutReported()
    }

    beforeEach(async () => {
      await page().send(drawWindow)
      await page().shows(WINDOW)
    })

    test('shows with its app only', async () => {
      await page().send(openSlidingPopup)
      await told()
      await ackConfigure(page().gate, Id.ChildXdg)
      await page().send(drawMenu, MAY_SLIDE, openSubmenu(Id.ChildXdg))
      await told(Submenu.Role)
      await ackConfigure(page().gate, Submenu.Xdg)
      await page().send(draw(Submenu.Surface, Id.SmallBuffer))
      await page().shows(SUBMENU_TOO)
      cover(true)
      expect(page().screen()).toEqual({})
      cover(false)
      expect(page().screen()).toEqual(SUBMENU_TOO)
    })

    test('has its place already when the app comes back', async () => {
      cover(true)
      await page().send(openSlidingPopup)
      expect(toldPlaces(page())).toEqual([OPENED_AT])
      await ackConfigure(page().gate, Id.ChildXdg)
      await page().send(drawMenu)
      await page().until(
        () => page().host.display.visible.size === 2,
        () => 'the popup to have a frame',
      )
      expect(page().screen()).toEqual({})
      cover(false)
      expect(page().screen()).toEqual(BOTH)
    })
  })
})
