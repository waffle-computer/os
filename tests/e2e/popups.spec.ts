import { expect, type Page } from '@playwright/test'
import { closeWaylandWindow, command, screen as terminalScreen } from './console'
import {
  buildMenuGuestWasm,
  buildPopupFarAwayGuestWasm,
  buildPopupFirstGuestWasm,
  buildPopupLeftBehindGuestWasm,
  buildPopupMoveGuestWasm,
  buildPopupsAtOnceGuestWasm,
  buildPopupSubsurfaceGuestWasm,
  buildReactiveMenuGuestWasm,
  POPUP_MOVE,
  POPUP_OPENS_AT,
  POPUP_SIZE,
} from './popup-guests'
import { FIRST_TERMINAL, loadDesktopModule, openDesktop, openTerminalWindow } from './desktop'
import { closeButton } from './desktop-controls'
import { PHONE, restingBox, snapshot, swipeHandle } from './phone'
import { clickWindow, runGuest, shownSurfaces, startGuest } from './shown-surfaces'
import { test } from './workspace'

const POPUP = '.wayland-popup'
const WINDOW_LAYER = { 10: ['10 red at 0,0'] }
/** With the popup, whose picture has the window's red patch in its middle. */
const BOTH = { ...WINDOW_LAYER, 50: ['50 red at 0,0'] }

/** A popup centred on the window's top left corner covers the Close button. */
async function closeWindowUnderPopup(page: Page) {
  const frame = page.locator('.wayland-window')
  const close = closeButton(frame)
  await expect(close).toBeVisible()
  await close.press('Enter')
  await expect(frame).toHaveCount(0)
  await expect(page.locator(POPUP)).toHaveCount(0)
  await expect.poll(() => terminalScreen(page)).toMatch(/~ \$$/)
}

test('a popup shows the subsurfaces that its first commit brings', async ({ page }) => {
  await runGuest(page, await buildPopupSubsurfaceGuestWasm())
  await expect
    .poll(() => shownSurfaces(page))
    .toEqual({
      10: ['10 red at 0,0'],
      50: ['50 red at 0,0', '13 red at 8,8', '15 blue at 12,12'],
    })
  await expect(page.locator(POPUP)).toBeVisible()

  await closeWindowUnderPopup(page)
  await command(page, 'pwd', '/home/user')
})

/** The window's picture once the window has opened and come to rest. */
async function windowAtRest(page: Page) {
  const frame = page.locator('.wayland-window')
  await expect.poll(() => frame.evaluate((el) => el.getAnimations().length)).toBe(0)
  return restingBox(frame.locator('.wayland-surface-host'))
}

/** Where the popup is from the corner of its window, with the window at rest. */
async function popupFromWindow(page: Page): Promise<{ x: number; y: number }> {
  const window = await windowAtRest(page)
  // The canvas, so that no border around it counts.
  const popup = (await page.locator(`${POPUP} canvas`).boundingBox())!
  return { x: Math.round(popup.x - window.x), y: Math.round(popup.y - window.y) }
}

test('a popup moves to where its client repositions it', async ({ page }) => {
  await runGuest(page, await buildPopupMoveGuestWasm())
  await expect
    .poll(() => shownSurfaces(page))
    .toEqual({ 10: ['10 red at 0,0'], 50: ['50 blue at 0,0'] })
  expect(await popupFromWindow(page)).toEqual(POPUP_OPENS_AT)
  await clickWindow(page)
  await expect
    .poll(() => shownSurfaces(page))
    .toEqual({ 10: ['10 red at 0,0'], 50: ['50 red at 0,0'] })
  const { x, y } = POPUP_OPENS_AT
  expect(await popupFromWindow(page)).toEqual({ x: x + POPUP_MOVE.x, y: y + POPUP_MOVE.y })

  await closeWaylandWindow(page)
  await command(page, 'pwd', '/home/user')
})

test('a popup with no room where its client wants it moves back onto the page', async ({
  page,
}) => {
  await runGuest(page, await buildPopupFarAwayGuestWasm())
  await expect.poll(() => shownSurfaces(page)).toEqual(WINDOW_LAYER)
  await clickWindow(page)
  await expect.poll(() => shownSurfaces(page)).toEqual(BOTH)
  const { width, height } = page.viewportSize()!
  await expect
    .poll(() => page.locator(`${POPUP} canvas`).boundingBox())
    .toEqual({
      x: width - POPUP_SIZE,
      y: height - POPUP_SIZE,
      width: POPUP_SIZE,
      height: POPUP_SIZE,
    })

  await closeWaylandWindow(page)
  await command(page, 'pwd', '/home/user')
})

test('a dismissed popup leaves the page, whatever its client does', async ({ page }) => {
  await runGuest(page, await buildMenuGuestWasm())
  await expect.poll(() => shownSurfaces(page)).toEqual(WINDOW_LAYER)
  await clickWindow(page)
  await expect.poll(() => shownSurfaces(page)).toEqual(BOTH)
  await page.keyboard.press('Escape')
  await expect(page.locator(POPUP)).toHaveCount(0)
  expect(await shownSurfaces(page)).toEqual(WINDOW_LAYER)

  await closeWaylandWindow(page)
  await command(page, 'pwd', '/home/user')
})

test('a popup leaves with its window', async ({ page }) => {
  await runGuest(page, await buildPopupLeftBehindGuestWasm())
  await expect.poll(() => shownSurfaces(page)).toEqual(BOTH)
  await clickWindow(page)
  await expect(page.locator(POPUP)).toHaveCount(0)
  await expect.poll(() => shownSurfaces(page)).toEqual(WINDOW_LAYER)

  await closeWaylandWindow(page)
  await command(page, 'pwd', '/home/user')
})

test('a client may wait for its popup before it draws the window', async ({ page }) => {
  await runGuest(page, await buildPopupFirstGuestWasm())
  await expect.poll(() => shownSurfaces(page)).toEqual(BOTH)
  expect(await popupFromWindow(page)).toEqual(POPUP_OPENS_AT)

  await closeWindowUnderPopup(page)
  await command(page, 'pwd', '/home/user')
})

interface Point {
  readonly x: number
  readonly y: number
}

interface DrawnPopup extends Point {
  readonly surface: string
}

/** Records every place where the page draws a popup, from its next load on. */
async function recordPopups(page: Page): Promise<() => Promise<readonly DrawnPopup[]>> {
  await page.addInitScript((selector) => {
    const places: DrawnPopup[] = []
    const look = () => {
      for (const popup of document.querySelectorAll<HTMLElement>(`${selector}:not([hidden])`)) {
        const { x, y } = popup.getBoundingClientRect()
        const surface = popup.dataset.surface!
        const last = places.findLast((place) => place.surface === surface)
        if (last?.x !== x || last.y !== y) places.push({ surface, x, y })
      }
      requestAnimationFrame(look)
    }
    look()
    Reflect.set(globalThis, 'popupPlaces', places)
  }, POPUP)
  return () => page.evaluate(() => Reflect.get(globalThis, 'popupPlaces'))
}

/** So little of the page is left beside these popups that they have to move to fit on it. */
const MENU_ROOM = 20
const SUBMENU_ROOM = 10

for (const [screen, options] of [
  ['a desktop', {}],
  ['a phone', PHONE],
] as const) {
  test.describe(`on ${screen}`, () => {
    test.use(options)

    test('popups that open with their window and menu are where they belong from the start', async ({
      page,
    }) => {
      const places = await recordPopups(page)
      const { width, height } = page.viewportSize()!
      const leaving = (room: number) => ({ width: width - room, height: height - room })
      await runGuest(
        page,
        await buildPopupsAtOnceGuestWasm(leaving(MENU_ROOM), leaving(SUBMENU_ROOM)),
      )
      await expect(page.locator(`${POPUP}[data-surface="60"]`)).toBeVisible()
      const window = await windowAtRest(page)
      const menu = { x: Math.min(window.x, MENU_ROOM), y: Math.min(window.y, MENU_ROOM) }
      const submenu = { x: Math.min(menu.x, SUBMENU_ROOM), y: Math.min(menu.y, SUBMENU_ROOM) }
      // Nothing moved them after their first frame, though the window was still opening then.
      expect(await places()).toEqual([
        { surface: '50', ...menu },
        { surface: '60', ...submenu },
      ])
    })
  })
}

test('a popup that opens while the strip scrolls to its window has its place there', async ({
  page,
}) => {
  await openDesktop(page)
  const desktop = await loadDesktopModule(page)
  await desktop.evaluate((d) => d.setLayoutMode('scrolling'))
  await openTerminalWindow(page, desktop)
  const { width, height } = page.viewportSize()!
  const menu = { width: width - MENU_ROOM, height: height - MENU_ROOM }
  await startGuest(page, await buildPopupsAtOnceGuestWasm(menu, menu))
  const popup = page.locator(`${POPUP}[data-surface="50"]`)
  await expect(popup).toBeVisible()
  const strip = page.locator('.wos-wm-scrolling')
  const left = async () => (await popup.boundingBox())!.x
  await expect.poll(() => strip.evaluate((layer) => layer.scrollLeft)).toBeGreaterThan(0)
  // It ends with the page, so it covers the window.
  await expect.poll(left).toBe(MENU_ROOM)
})

test.describe('on a phone', () => {
  test.use(PHONE)

  test('a popup shows with its app only', async ({ page }) => {
    await runGuest(page, await buildPopupMoveGuestWasm())
    await expect(page.locator(POPUP)).toBeVisible()
    await swipeHandle(page, 240, 0)
    await expect.poll(async () => (await snapshot(page)).focusedId).toBe(FIRST_TERMINAL)
    await expect(page.locator(POPUP)).toBeHidden()
    await swipeHandle(page, -240, 0)
    await expect(page.locator(POPUP)).toBeVisible()
    expect(await popupFromWindow(page)).toEqual(POPUP_OPENS_AT)
  })
})

test('a nested menu follows an offset stage and refits against the page', async ({ page }) => {
  await openDesktop(page)
  const stage = page.locator('#desktop-stage')
  await stage.evaluate((el) => {
    el.style.margin = '47px 0 0 93px'
    el.style.width = 'calc(100% - 93px)'
  })
  await startGuest(page, await buildReactiveMenuGuestWasm())
  const menu = page.locator(`${POPUP}[data-surface="50"]`)
  const submenu = page.locator(`${POPUP}[data-surface="60"]`)
  await expect(submenu).toBeVisible()
  const origin = await windowAtRest(page)
  const corner = { x: origin.x, y: origin.y }
  await expect.poll(() => menu.boundingBox()).toMatchObject(corner)
  await expect
    .poll(() => submenu.boundingBox())
    .toMatchObject({
      x: origin.x + POPUP_SIZE,
      y: origin.y + POPUP_SIZE,
    })

  // The title remains reachable, but the submenu would run past the right and bottom edges.
  const width = origin.x + POPUP_SIZE + 24
  const height = origin.y + POPUP_SIZE + 16
  await page.setViewportSize({ width, height })
  await expect
    .poll(() => submenu.boundingBox())
    .toMatchObject({
      x: width - POPUP_SIZE,
      y: height - POPUP_SIZE,
    })
  const moved = await windowAtRest(page)
  await expect.poll(() => menu.boundingBox()).toMatchObject({ x: moved.x, y: moved.y })
})
