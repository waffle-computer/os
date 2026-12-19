import { expect, type Page } from '@playwright/test'
import { closeWaylandWindow, command } from './console'
import {
  buildMenuGuestWasm,
  buildPopupFarAwayGuestWasm,
  buildPopupLeftBehindGuestWasm,
  buildPopupMoveGuestWasm,
  buildPopupSubsurfaceGuestWasm,
  POPUP_MOVE,
  POPUP_OPENS_AT,
  POPUP_SIZE,
} from './popup-guests'
import { clickWindow, runGuest, shownSurfaces } from './shown-surfaces'
import { test } from './workspace'

const POPUP = '.wayland-popup'
const WINDOW_LAYER = { 10: ['10 red at 0,0'] }
/** With the popup, whose picture has the window's red patch in its middle. */
const BOTH = { ...WINDOW_LAYER, 50: ['50 red at 0,0'] }

test('a popup shows the subsurfaces that its first commit brings', async ({ page }) => {
  await runGuest(page, await buildPopupSubsurfaceGuestWasm())
  await expect
    .poll(() => shownSurfaces(page))
    .toEqual({
      10: ['10 red at 0,0'],
      50: ['50 red at 0,0', '13 red at 8,8', '15 blue at 12,12'],
    })
  await expect(page.locator(POPUP)).toBeVisible()

  await closeWaylandWindow(page)
  await command(page, 'pwd', '/home/user')
})

/** Where the popup is, from the corner of its window. */
async function popupFromWindow(page: Page): Promise<{ x: number; y: number }> {
  // The canvas, so that no border around it counts.
  const popup = (await page.locator(`${POPUP} canvas`).boundingBox())!
  const window = (await page.locator('.wayland-window .wayland-surface-host').boundingBox())!
  return { x: Math.round(popup.x - window.x), y: Math.round(popup.y - window.y) }
}

test('a popup moves to where its client repositions it', async ({ page }) => {
  await runGuest(page, await buildPopupMoveGuestWasm())
  await expect
    .poll(() => shownSurfaces(page))
    .toEqual({ 10: ['10 red at 0,0'], 50: ['50 blue at 0,0'] })
  // A window that opens still rises into place, and its popup follows once it is there.
  await expect.poll(() => popupFromWindow(page)).toEqual(POPUP_OPENS_AT)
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
