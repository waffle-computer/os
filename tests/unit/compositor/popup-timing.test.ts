import { beforeEach, describe, expect, test } from 'bun:test'
import { XdgPopupEvent } from '../../../src/compositor/index'
import type { FakeElement } from '../wm/fake-dom'
import { installPage, layer } from './page-harness'
import {
  eventsOf,
  IN_THE_MIDDLE,
  MAY_SLIDE,
  OPENED_AT,
  openSlidingPopup,
  openSubmenu,
  PAGE,
  Submenu,
  toldPlaces,
} from './popup-client'
import {
  ackConfigure,
  commit,
  destroySurface,
  draw,
  getPopup,
  Id,
  openOther,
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

  describe('along with the first frame', () => {
    /** The client asks before its frame is on screen, and hears nothing until then. */
    const askEarly = async (role: number, ...requests: readonly (readonly Uint8Array[])[]) => {
      page().host.display.hold = true
      await page().send(...requests)
      expect(toldPlaces(page(), role)).toEqual([])
      page().letGo()
      await told(role)
    }

    test('of its window waits for the place of the window', async () => {
      await askEarly(Id.ChildRole, drawWindow, openSlidingPopup)
      expect(toldPlaces(page())).toEqual([OPENED_AT])
    })

    test('of its menu waits for the place of the menu', async () => {
      page().host.windowsAt = NEAR_CORNER
      await askEarly(Id.ChildRole, drawWindow, openSlidingPopup)
      // The menu slides back until it ends with the page.
      expect(toldPlaces(page())).toEqual([{ x: 5 - WIDE, y: 3 - WIDE }])
      await ackConfigure(page().gate, Id.ChildXdg)
      await askEarly(Submenu.Role, drawMenu, openSubmenu(Id.ChildXdg))
      // From there its submenu fits. At the corner of the window it would have to slide too.
      expect(toldPlaces(page(), Submenu.Role)).toEqual([OPENED_AT])
    })

    test('goes where its client asked last', async () => {
      await askEarly(
        Id.ChildRole,
        drawWindow,
        openSlidingPopup,
        reposition(1, 30, 20),
        reposition(2, 40, 60),
      )
      expect(toldPlaces(page())).toEqual([{ x: OPENED_AT.x + 40, y: OPENED_AT.y + 60 }])
      expect(eventsOf(page(), Id.ChildRole, XdgPopupEvent.Repositioned)).toEqual([[2]])
    })
  })

  describe('while its window moves to its place', () => {
    test('waits until the window is there', async () => {
      await page().send(drawWindow)
      await page().shows({ [Id.Parent]: [layer(Id.Parent, WIDE)] })
      const opening = windowElement()!.parentElement!.animate(
        [{ transform: 'translateY(6px)' }, { transform: 'none' }],
        { duration: 180 },
      )
      await page().send(openSlidingPopup)
      page().host.host.handleLayoutReported()
      await page().send()
      expect(toldPlaces(page())).toEqual([])
      opening.finish()
      page().host.host.handleLayoutReported()
      await page().send()
      expect(toldPlaces(page())).toEqual([OPENED_AT])
    })
  })

  describe('from a window that never shows', () => {
    beforeEach(async () => {
      await page().send(openOther, openSlidingPopup.slice(0, -2))
      await page().send(getPopup(Id.ChildXdg, Id.ChildRole, Id.OtherXdg), commit(Id.Child))
    })

    test('holds up no popup of another one', async () => {
      await page().send(drawWindow, openSubmenu(Id.ParentXdg))
      await told(Submenu.Role)
      expect(toldPlaces(page(), Submenu.Role)).toEqual([OPENED_AT])
      expect(toldPlaces(page())).toEqual([])
    })

    test('goes with it', async () => {
      await page().send(destroySurface(Id.Other))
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
