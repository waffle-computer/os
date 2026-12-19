import { describe, expect, test } from 'bun:test'
import { XdgPopupEvent, XdgWmBaseError } from '../../../src/compositor/index'
import { installDrawnPage, layer } from './page-harness'
import { makeSubmenu, openSubmenu, Submenu } from './popup-client'
import {
  ackConfigure,
  CLIENT,
  commit,
  createSurface,
  destroyPopup,
  destroySurface,
  destroyToplevel,
  destroyXdgSurface,
  draw,
  getPopup,
  getXdgSurface,
  grabPopup,
  Id,
  openOther,
  openPopup,
  openWindow,
  setup,
  SMALL,
  unmap,
  WIDE,
} from './worker-client'

const OTHER_CLIENT = 2
const NO_PARENT = 0
/** The client has had no input yet, so a grab by any serial dismisses its popup at once. */
const WRONG_SERIAL = 999_999

const closeWindow = [
  destroyToplevel(Id.ParentRole),
  destroyXdgSurface(Id.ParentXdg),
  destroySurface(Id.Parent),
]
const WINDOW = { [Id.Parent]: [layer(Id.Parent, WIDE)] }
const WINDOW_AND_POPUP = { ...WINDOW, [Id.Child]: [layer(Id.Child, SMALL)] }

describe('the parent of a popup', () => {
  const page = installDrawnPage()

  /** The popups that the client was told to destroy, in that order. */
  const dismissed = () =>
    page()
      .gate.events(CLIENT)
      .filter(
        ({ objectId, opcode }) =>
          (objectId === Id.ChildRole || objectId === Submenu.Role) &&
          opcode === XdgPopupEvent.PopupDone,
      )
      .map(({ objectId }) => objectId)
  const popups = () => page().host.host.popupCount

  const openMenu = async () => {
    await page().send(openPopup)
    await ackConfigure(page().gate, Id.ChildXdg)
    await page().send(draw(Id.Child, Id.SmallBuffer))
    await page().shows(WINDOW_AND_POPUP)
  }
  const openBoth = async () => {
    await openMenu()
    await page().send(openSubmenu(Id.ChildXdg))
    expect(popups()).toBe(2)
  }

  /** Has another client open a window with a popup. */
  const openInOtherClient = async () => {
    const { gate } = page()
    gate.connect(OTHER_CLIENT)
    await gate.send(OTHER_CLIENT, setup.concat(openWindow))
    await ackConfigure(gate, Id.ParentXdg, OTHER_CLIENT)
    await gate.send(OTHER_CLIENT, draw(Id.Parent, Id.WideBuffer).concat(openPopup))
    page().step()
    await ackConfigure(gate, Id.ChildXdg, OTHER_CLIENT)
    await gate.send(OTHER_CLIENT, draw(Id.Child, Id.SmallBuffer))
  }

  describe.each([
    ['the popup itself', makeSubmenu(Submenu.Xdg)],
    ['a surface that is no window or popup', makeSubmenu(Id.ChildXdg)],
    ['nothing', makeSubmenu(NO_PARENT)],
  ])('that is %s', (_name, submenu) => {
    const requests = openPopup
      .slice(0, -2)
      .concat(submenu, commit(Submenu.Surface), getPopup(Id.ChildXdg, Id.ChildRole, Submenu.Xdg))
      .concat(commit(Id.Child))

    test('is an error', async () => {
      expect(await page().gate.fail(CLIENT, requests)).toEqual({
        objectId: Id.WmBase,
        code: XdgWmBaseError.InvalidPopupParent,
      })
    })

    test('keeps no popup of another client from opening', async () => {
      page().gate.push(CLIENT, requests)
      await openInOtherClient()
      await page().shows(WINDOW_AND_POPUP)
    })
  })

  describe('takes it along', () => {
    test.each([
      ['closes', closeWindow],
      ['unmaps', unmap(Id.Parent)],
      ['loses its surface', [destroySurface(Id.Parent)]],
    ])('when it %s', async (_name, requests) => {
      await openBoth()
      await page().send(requests)
      expect(dismissed()).toEqual([Submenu.Role, Id.ChildRole])
      expect(popups()).toBe(0)
      page().step()
      expect(page().popupAt(Id.Child)).toBeNull()
    })

    test('when it is a popup that unmaps', async () => {
      await openBoth()
      await page().send(unmap(Id.Child))
      expect(dismissed()).toEqual([Submenu.Role])
      expect(popups()).toBe(0)
      await page().shows(WINDOW)
    })

    test('and the client may destroy them in any order then', async () => {
      await openBoth()
      await page().send(closeWindow, destroyPopup(Id.ChildRole), destroyPopup(Submenu.Role))
      expect(popups()).toBe(0)
    })

    test('and leaves the popups of other windows', async () => {
      await page().send(openOther)
      await openMenu()
      await page().send(openSubmenu(Id.OtherXdg))
      expect(popups()).toBe(2)
      await page().send(closeWindow)
      expect(dismissed()).toEqual([Id.ChildRole])
      expect(popups()).toBe(1)
    })
  })

  test('has to be open first', async () => {
    await page().send(openOther.slice(0, -1), openPopup)
    await page().send(openSubmenu(Id.OtherXdg))
    expect(dismissed()).toEqual([Submenu.Role])
    expect(popups()).toBe(1)
  })

  test('is no later popup on its xdg_surface', async () => {
    await page().send(openPopup.slice(0, -1), grabPopup(Id.ChildRole, WRONG_SERIAL))
    await page().send(
      makeSubmenu(Id.ChildXdg),
      destroyPopup(Id.ChildRole),
      getPopup(Id.ChildXdg, Id.ChildRole, Submenu.Xdg),
      commit(Submenu.Surface),
      commit(Id.Child),
    )
    expect(dismissed()).toEqual([Id.ChildRole, Submenu.Role, Id.ChildRole])
    expect(popups()).toBe(0)
  })

  test('is not the later surface with its id', async () => {
    await openMenu()
    await page().send(
      closeWindow,
      createSurface(Id.Parent),
      getXdgSurface(Id.ParentXdg, Id.Parent),
      getPopup(Id.ParentXdg, Id.ParentRole, Id.ChildXdg),
      commit(Id.Parent),
    )
    await openInOtherClient()
    await page().shows(WINDOW_AND_POPUP)
  })

  test('can open again and have the next popup', async () => {
    await openMenu()
    await page().send(unmap(Id.Parent), destroyPopup(Id.ChildRole), commit(Id.Parent))
    await ackConfigure(page().gate, Id.ParentXdg)
    await page().send(draw(Id.Parent, Id.WideBuffer))
    await page().send(getPopup(Id.ChildXdg, Id.ChildRole, Id.ParentXdg), commit(Id.Child))
    await ackConfigure(page().gate, Id.ChildXdg)
    await page().send(draw(Id.Child, Id.SmallBuffer))
    await page().shows(WINDOW_AND_POPUP)
  })
})
