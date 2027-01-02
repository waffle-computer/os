import { beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { WorkerOutType, XdgPositionerRequest } from '../../../src/compositor/index'
import { LayoutMode, MAIN_OUTPUT, WindowStateKey, WmCommandKind } from '../../../src/wm'
import type { FakeElement } from '../wm/fake-dom'
import { installPage, layer } from './page-harness'
import {
  MAY_SLIDE,
  OPENED_AT,
  openSlidingPopup,
  openSubmenu,
  PAGE,
  Submenu,
  toldPlaces,
} from './popup-client'
import { ackConfigure, draw, Id, openPopupBy, positioner, SMALL, TINY, WIDE } from './worker-client'

const WINDOW = { [Id.Parent]: [layer(Id.Parent, WIDE)] }
const MENU = { [Id.Child]: [layer(Id.Child, SMALL)] }
/** Almost as wide as the page, so that it fits at few places. */
const MENU_SIZE = { width: PAGE.width - 20, height: 300 }

describe('a popup of a window that moves', () => {
  const page = installPage({ hasDesktop: true })
  const desktop = () => page().host.desktop!
  const openWindow = async () => {
    await page().send(draw(Id.Parent, Id.WideBuffer))
    await page().shows(WINDOW)
  }
  const openMenu = async () => {
    await openWindow()
    desktop().settle()
    await page().send(openSlidingPopup)
    await ackConfigure(page().gate, Id.ChildXdg)
  }
  const place = () => {
    const [window] = page().host.mounts.values()
    const { left, top } = window!.getBoundingClientRect()
    return { x: left, y: top }
  }
  const destination = () => {
    const [window] = page().host.mounts.values()
    return desktop().destinationOf(window as unknown as FakeElement)!
  }

  describe('back to its size', () => {
    beforeEach(async () => {
      await openWindow()
      const [id] = page().host.mounts.keys()
      const toggle = () =>
        desktop().run({
          kind: WmCommandKind.ToggleState,
          id: id!,
          state: WindowStateKey.Maximized,
        })
      toggle()
      desktop().settle()
      toggle()
      expect(place()).not.toEqual(destination())
    })

    test('has its place before the window gets there', async () => {
      await page().send(openSlidingPopup)
      expect(toldPlaces(page())).toEqual([OPENED_AT])
    })

    test('has it when a press on a resize handle stops the window', async () => {
      const [id] = page().host.mounts.keys()
      await page().send(openSlidingPopup)
      desktop().touchHandle(id!)
      expect(place()).toEqual(destination())
      await page().send()
      expect(toldPlaces(page())).toEqual([OPENED_AT])
    })
  })

  test('is in its place from the start if it opens with the window', async () => {
    await page().send(draw(Id.Parent, Id.WideBuffer), openSlidingPopup)
    await ackConfigure(page().gate, Id.ChildXdg)
    await page().send(draw(Id.Child, Id.SmallBuffer))
    await page().shows({ ...WINDOW, ...MENU })
    const { x, y } = destination()
    const beside = { x: x + OPENED_AT.x, y: y + OPENED_AT.y }
    expect(place()).not.toEqual({ x, y })
    expect(page().popupAt(Id.Child)).toEqual(beside)
    desktop().settle()
    expect(place()).toEqual({ x, y })
    expect(page().popupAt(Id.Child)).toEqual(beside)
  })

  test.each(['presentation', 'output'])(
    'hides on %s abort and returns without another commit',
    async (scope) => {
      await openMenu()
      await page().send(draw(Id.Child, Id.SmallBuffer))
      const shown = { ...WINDOW, ...MENU }
      await page().shows(shown)
      const [id, mount] = page().host.mounts.entries().next().value!
      const position = desktop().placeOf(id)
      const popup = page().popupAt(Id.Child)
      expect(position?.now).toEqual(place())
      const full = scope === 'output'
      if (full) desktop().dispose()
      else desktop().firstPresentation.abort()
      expect(page().screen()).toEqual({})
      expect(desktop().placeOf(id)).toEqual(full ? null : position)
      expect(mount.isConnected).toBe(!full)
      if (full) desktop().remount()
      else desktop().present()
      expect(desktop().placeOf(id)).toEqual(position)
      expect(page().host.mounts.get(id)).toBe(mount)
      expect(page().screen()).toEqual(shown)
      expect(page().popupAt(Id.Child)).toEqual(popup)
      expect(toldPlaces(page())).toEqual([OPENED_AT])
    },
  )

  test('a placement read during reattachment restores the popup and IME origin once', async () => {
    await openMenu()
    await page().send(draw(Id.Child, Id.SmallBuffer))
    const shown = { ...WINDOW, ...MENU }
    await page().shows(shown)
    const { host, mounts, engine, receive } = page().host
    const [id, mount] = mounts.entries().next().value!
    host.handleWindowFocusChanged(id)
    const cursorRect = { x: 3, y: 7, width: 1, height: 18 }
    receive({
      type: WorkerOutType.TextInputState,
      event: {
        connectionGen: Number(mount.dataset.connection),
        surfaceId: Id.Parent,
        enabled: true,
        cursorRect,
      },
      surfaceIncarnation: 1,
      focusGen: 1,
    })
    const ime = document.activeElement as HTMLElement
    expect(ime.className).toBe('wos-ime-input')
    const { x, y } = place()
    expect(ime.style.top).toBe(`${y + cursorRect.y}px`)
    const desk = desktop()
    desk.firstPresentation.abort()
    expect(page().screen()).toEqual({})
    const shift = 20
    desk.stageTop += shift
    engine.run([{ kind: WmCommandKind.UpdateWindow, id, title: 'Changed while hidden' }])
    const reported = spyOn(host, 'handleLayoutReported')
    const current = { x, y: y + shift }
    desk.present(undefined, () => ({
      update() {
        expect(desk.placeOf(id)?.now).toEqual(current)
      },
      dispose() {},
    }))
    desk.draw()
    expect(reported).toHaveBeenCalledTimes(1)
    expect(place()).toEqual(current)
    expect(page().screen()).toEqual(shown)
    expect(page().popupAt(Id.Child)).toEqual({ x: x + OPENED_AT.x, y: current.y + OPENED_AT.y })
    expect(ime.style.top).toBe(`${current.y + cursorRect.y}px`)
  })

  test('a popup hides as soon as its still-painted parent minimizes', async () => {
    await openMenu()
    await page().send(draw(Id.Child, Id.SmallBuffer))
    await page().shows({ ...WINDOW, ...MENU })
    const [id, mount] = page().host.mounts.entries().next().value!
    // The departure inherits visible paint from the layer despite its logical hidden flag.
    const browser = mount.ownerDocument.defaultView!
    const read = browser.getComputedStyle.bind(browser)
    const visible = read(mount)
    const styles = spyOn(browser, 'getComputedStyle').mockImplementation((node) =>
      node === mount ? visible : read(node),
    )
    try {
      desktop().run({ kind: WmCommandKind.ToggleState, id, state: WindowStateKey.Minimized })
      expect(desktop().placeOf(id)?.hidden).toBe(true)
      expect(page().screen()).toEqual({})
      desktop().run({ kind: WmCommandKind.Focus, id })
      expect(page().screen()).toEqual({ ...WINDOW, ...MENU })
    } finally {
      styles.mockRestore()
    }
  })

  test('hides while the window is dragged, and its submenu too', async () => {
    await openMenu()
    await page().send(draw(Id.Child, Id.SmallBuffer), openSubmenu(Id.ChildXdg))
    await ackConfigure(page().gate, Submenu.Xdg)
    await page().send(draw(Submenu.Surface, Id.TinyBuffer))
    const SUBMENU = { [Submenu.Surface]: [layer(Submenu.Surface, TINY)] }
    await page().shows({ ...WINDOW, ...MENU, ...SUBMENU })
    const before = place()

    const [window] = page().host.mounts.values()
    desktop().pickUp(window as unknown as FakeElement, { x: 300, y: 100 })
    expect(desktop().isDragging).toBe(true)
    expect(place()).toEqual({ x: before.x + 300, y: before.y + 100 })
    await page().shows(WINDOW)
    // Releasing the window makes its popups ask for placement, flushing this pending change.
    const [id] = page().host.mounts.keys()
    page().host.engine.run([{ kind: WmCommandKind.UpdateWindow, id: id!, title: 'Updated' }])
    desktop().letGo()
    desktop().settle()
    await page().shows({ ...WINDOW, ...MENU, ...SUBMENU })
    const { x, y } = place()
    expect(x).toBe(before.x + 300)
    expect(page().popupAt(Id.Child)).toEqual({ x: x + OPENED_AT.x, y: y + OPENED_AT.y })
  })

  test('stays on the page when the strip brings a new window there', async () => {
    const layout = LayoutMode.Scrolling
    desktop().run({ kind: WmCommandKind.SetLayout, output: MAIN_OUTPUT, layout })
    for (const id of ['term-1', 'term-2']) desktop().openTerminal(id)
    desktop().settle()
    await openWindow()
    desktop().finishAnimations()
    expect(desktop().isScrolling).toBe(true)

    const { width, height } = MENU_SIZE
    await page().send(
      openPopupBy(MAY_SLIDE, positioner(XdgPositionerRequest.SetSize, [width, height])),
    )
    await ackConfigure(page().gate, Id.ChildXdg)
    await page().send(draw(Id.Child, Id.SmallBuffer))
    desktop().settle()
    await page().shows({ ...WINDOW, ...MENU })
    const { x } = page().popupAt(Id.Child)!
    expect(x).toBeGreaterThanOrEqual(0)
    expect(x + width).toBeLessThanOrEqual(PAGE.width)
  })
})
