import { beforeEach, describe, expect, test } from 'bun:test'
import {
  WlPointerEvent,
  XdgPopupEvent,
  XdgPositionerConstraintAdjustment,
  XdgPositionerRequest,
} from '../../../src/compositor/index'
import { DismissReason, WmCommandKind } from '../../../src/wm'
import type { FakeElement } from '../wm/fake-dom'
import { installDrawnPage, layer } from './page-harness'
import {
  ackConfigure,
  CLIENT,
  commit,
  destroyPopup,
  draw,
  getPointer,
  getPopup,
  getXdgSurface,
  grabPopup,
  Id,
  openPopup,
  openPopupBy,
  positioner,
  reposition,
  SMALL,
  TINY,
  WIDE,
} from './worker-client'

/** The popup's place when nothing is in its way: centred on the corner of its window. */
const OPENED_AT = { x: -WIDE / 2, y: -WIDE / 2 }
const SUBMENU_ROLE = 60
const PAGE = { width: 1280, height: 720 }
const IN_THE_MIDDLE = { x: 300, y: 200 }

const mayDo = (adjustment: number) =>
  positioner(XdgPositionerRequest.SetConstraintAdjustment, [adjustment])
const MAY_SLIDE = mayDo(
  XdgPositionerConstraintAdjustment.SlideX | XdgPositionerConstraintAdjustment.SlideY,
)
const REACTIVE = positioner(XdgPositionerRequest.SetReactive)

describe('a popup on the page', () => {
  const page = installDrawnPage()

  const eventsOf = (objectId: number, opcode: number) =>
    page()
      .gate.events(CLIENT)
      .filter((event) => event.objectId === objectId && event.opcode === opcode)
      .map(({ args }) => args)
  const signed = (args: readonly number[]) => args.map((arg) => arg | 0)
  /** Everywhere that the client was told its popup goes. */
  const toldPlaces = (role: number = Id.ChildRole) =>
    eventsOf(role, XdgPopupEvent.Configure).map((args) => {
      const [x, y] = signed(args)
      return { x, y }
    })
  const isDone = (role: number) => eventsOf(role, XdgPopupEvent.PopupDone).length === 1

  /** Puts the window there, and has the page tell the compositor that windows have moved. */
  const moveWindow = async ({ x, y }: { x: number; y: number }) => {
    const [window] = page().host.mounts.values()
    const element = window as unknown as FakeElement
    element.getBoundingClientRect = () => ({ left: x, top: y, width: WIDE, height: WIDE })
    page().host.host.handleLayoutReported()
    await page().send()
  }

  const show = async (surface: number, xdg: number, buffer: number) => {
    await ackConfigure(page().gate, xdg)
    await page().send(draw(surface, buffer))
    await page().until(
      () => surface in page().screen(),
      () => `the popup ${surface} to open`,
    )
  }

  describe('that is to stay on it', () => {
    test('opens left of its window and above it', async () => {
      await moveWindow(IN_THE_MIDDLE)
      await page().send(openPopupBy(MAY_SLIDE))
      expect(toldPlaces()).toEqual([OPENED_AT])
      await show(Id.Child, Id.ChildXdg, Id.SmallBuffer)
      const { x, y } = IN_THE_MIDDLE
      expect(page().popupAt(Id.Child)).toEqual({ x: x + OPENED_AT.x, y: y + OPENED_AT.y })
    })

    test('goes no further than the edges of the page', async () => {
      await moveWindow({ x: 3, y: PAGE.height - 2 })
      await page().send(openPopupBy(MAY_SLIDE))
      expect(toldPlaces()).toEqual([{ x: -3, y: 2 - WIDE }])
    })

    test('is put by where its window is when the client repositions it', async () => {
      await page().send(openPopupBy(MAY_SLIDE))
      expect(toldPlaces()).toEqual([{ x: 0, y: 0 }])
      await moveWindow(IN_THE_MIDDLE)
      await page().send(reposition(1, 0, 0))
      expect(toldPlaces().at(-1)).toEqual(OPENED_AT)
    })

    test('counts from the popup that it opened from', async () => {
      await moveWindow({ x: 5, y: 5 })
      await page().send(openPopup)
      await show(Id.Child, Id.ChildXdg, Id.SmallBuffer)
      await page().send(
        MAY_SLIDE,
        getXdgSurface(Id.OtherXdg, Id.Other),
        getPopup(Id.OtherXdg, SUBMENU_ROLE, Id.ChildXdg),
        commit(Id.Other),
      )
      // The menu is at (-3, -3) on the page.
      expect(toldPlaces(SUBMENU_ROLE)).toEqual([{ x: 3, y: 3 }])
    })
  })

  describe('whose window moves', () => {
    const open = async (...rules: readonly Uint8Array[]) => {
      await moveWindow(IN_THE_MIDDLE)
      await page().send(openPopupBy(MAY_SLIDE, ...rules))
      await show(Id.Child, Id.ChildXdg, Id.SmallBuffer)
    }

    test('is placed again if it is reactive and has no room there', async () => {
      await open(REACTIVE)
      await moveWindow({ x: 50, y: 60 })
      expect(toldPlaces()).toEqual([OPENED_AT])
      await moveWindow({ x: 2, y: 60 })
      expect(toldPlaces()).toEqual([OPENED_AT, { x: -2, y: OPENED_AT.y }])
      expect(eventsOf(Id.ChildRole, XdgPopupEvent.Repositioned)).toEqual([])
      expect(page().popupAt(Id.Child)).toEqual({ x: 2 + OPENED_AT.x, y: 60 + OPENED_AT.y })
      await ackConfigure(page().gate, Id.ChildXdg)
      await page().send(commit(Id.Child))
      await page().until(
        () => page().popupAt(Id.Child)?.x === 0,
        () => 'the popup to move back onto the page',
      )
    })

    test('is placed again if it is reactive and the page shrinks', async () => {
      await open(REACTIVE)
      page().host.host.updateOutput({ width: IN_THE_MIDDLE.x + 2 })
      await page().send()
      expect(toldPlaces()).toEqual([OPENED_AT, { x: 2 - WIDE, y: OPENED_AT.y }])
    })

    test('just goes along if it is not reactive', async () => {
      await open()
      await moveWindow({ x: 2, y: 60 })
      expect(toldPlaces()).toEqual([OPENED_AT])
      expect(page().popupAt(Id.Child)).toEqual({ x: 2 + OPENED_AT.x, y: 60 + OPENED_AT.y })
    })
  })

  describe('that the user dismisses', () => {
    let serial = 0

    const press = async () => {
      await page().send(getPointer)
      page().pointer('pointerdown', Id.Parent, 1, 1, { pointerId: 1, button: 0 })
      page().step()
      await page().send()
      serial = eventsOf(Id.Pointer, WlPointerEvent.Button).at(-1)![0]!
    }
    const openSubmenu = (parentXdg: number) => [
      getXdgSurface(Id.OtherXdg, Id.Other),
      getPopup(Id.OtherXdg, SUBMENU_ROLE, parentXdg),
      commit(Id.Other),
    ]
    const dismiss = async () => {
      const [layer] = page().host.engine.frame.get().layers
      const reason = DismissReason.Escape
      page().host.engine.run([{ kind: WmCommandKind.DismissLayer, id: layer!.id, reason }])
      page().step()
      await page().send()
    }
    const WINDOW_ONLY = { [Id.Parent]: [layer(Id.Parent, WIDE)] }

    beforeEach(async () => {
      await press()
      await page().send(openPopup.slice(0, -1), grabPopup(Id.ChildRole, serial), commit(Id.Child))
      await show(Id.Child, Id.ChildXdg, Id.SmallBuffer)
    })

    test('leaves it at once, whatever its client still draws', async () => {
      await dismiss()
      expect(isDone(Id.ChildRole)).toBe(true)
      expect(page().screen()).toEqual(WINDOW_ONLY)
      await page().send(reposition(1, 5, 5), draw(Id.Child, Id.TinyBuffer))
      page().step()
      await page().shows(WINDOW_ONLY)
      expect(toldPlaces()).toHaveLength(1)
      await page().send(destroyPopup(Id.ChildRole))
      await page().shows(WINDOW_ONLY)
    })

    test('makes room for the next popup on its surface', async () => {
      await dismiss()
      await page().send(destroyPopup(Id.ChildRole))
      await page().send(getPopup(Id.ChildXdg, Id.ChildRole, Id.ParentXdg), commit(Id.Child))
      await show(Id.Child, Id.ChildXdg, Id.TinyBuffer)
      expect(page().screen()[Id.Child]).toEqual([layer(Id.Child, TINY)])
    })

    test('takes along what opened on top of it', async () => {
      await page().send(openSubmenu(Id.ChildXdg))
      await show(Id.Other, Id.OtherXdg, Id.SmallBuffer)
      expect(page().screen()[Id.Other]).toEqual([layer(Id.Other, SMALL)])
      await dismiss()
      expect(isDone(SUBMENU_ROLE)).toBe(true)
      expect(isDone(Id.ChildRole)).toBe(true)
      expect(page().screen()).toEqual(WINDOW_ONLY)
    })

    test('leaves no place for a submenu that its client opens meanwhile', async () => {
      await dismiss()
      await page().send(openSubmenu(Id.ChildXdg))
      expect(isDone(SUBMENU_ROLE)).toBe(true)
      expect(toldPlaces(SUBMENU_ROLE)).toEqual([])
    })
  })

  test('that may not grab the input never opens', async () => {
    await page().send(openPopup.slice(0, -1), grabPopup(Id.ChildRole, 999_999), commit(Id.Child))
    expect(isDone(Id.ChildRole)).toBe(true)
    expect(toldPlaces()).toEqual([])
    expect(page().host.host.popupCount).toBe(0)
  })
})
