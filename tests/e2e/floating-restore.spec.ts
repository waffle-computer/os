import { expect, type Locator, type Page } from '@playwright/test'
import { LayoutConst, LayoutMode, type LayoutModeValue } from '../../src/wm'
import { closeWaylandWindow, installBinary, submit } from './console'
import { FIRST_TERMINAL, focusWindow, openDesktop } from './desktop'
import {
  buildWaylandResizableGuestWasm,
  RESIZABLE_CLIENT_SIZE,
  RESIZABLE_CLIENT_TITLE,
} from './wayland-resizable'
import { test } from './workspace'

const CLIENT = '/home/user/wl-resizable'
const OWN_FRAME = {
  width: RESIZABLE_CLIENT_SIZE.width,
  height: RESIZABLE_CLIENT_SIZE.height + LayoutConst.TitleBarHeightPx,
}

async function setLayout(page: Page, layout: LayoutModeValue) {
  await page.locator(`.wos-top-layout[data-layout="${layout}"]`).click()
}

async function launch(page: Page): Promise<Locator> {
  await submit(page, CLIENT)
  const win = page.locator('.wayland-window')
  await expect(win).toBeVisible()
  await expect(win.locator('.wayland-title')).toHaveText(RESIZABLE_CLIENT_TITLE)
  return win
}

/** The window's box once it stopped moving: opening and layout changes animate its position. */
async function settledBox(win: Locator) {
  const moving = await win.evaluate((el) => el.getAnimations().length > 0)
  return moving ? null : win.boundingBox()
}

/** Waits until the client has drawn at the size of a frame larger than its own. */
async function expectClientFills(win: Locator) {
  await expect
    .poll(async () => {
      const frame = await win.boundingBox()
      const canvas = await win.locator('.wayland-canvas').boundingBox()
      if (!frame || !canvas) return null
      return {
        larger: frame.width > OWN_FRAME.width && frame.height > OWN_FRAME.height,
        width: Math.round(frame.width - canvas.width),
        height: Math.round(frame.height - canvas.height),
      }
    })
    .toEqual({ larger: true, width: 0, height: LayoutConst.TitleBarHeightPx })
}

test('a Wayland window returns to Floating at its own size and place', async ({ page }) => {
  const desktop = await openDesktop(page)
  await installBinary(page, CLIENT, await buildWaylandResizableGuestWasm())
  const win = await launch(page)
  await expect.poll(() => settledBox(win)).toMatchObject(OWN_FRAME)
  const own = await settledBox(win)

  for (const layout of [LayoutMode.Tiling, LayoutMode.Scrolling]) {
    await setLayout(page, layout)
    await expectClientFills(win)
    await setLayout(page, LayoutMode.Floating)
    await expect.poll(() => settledBox(win)).toEqual(own)
  }

  const title = win.locator('.wayland-title')
  await title.dblclick()
  await expectClientFills(win)
  await title.dblclick()
  await expect.poll(() => settledBox(win)).toEqual(own)
  await closeWaylandWindow(page)

  // A window that opens in a tile has its own size when it first floats.
  await setLayout(page, LayoutMode.Tiling)
  await focusWindow(page, desktop, FIRST_TERMINAL)
  const tiled = await launch(page)
  await expectClientFills(tiled)
  await setLayout(page, LayoutMode.Floating)
  await expect.poll(() => settledBox(tiled)).toMatchObject(OWN_FRAME)
  await closeWaylandWindow(page)
})
