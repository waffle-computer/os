import { expect, type Page } from '@playwright/test'
import { LayoutConst, LayoutMode } from '../../src/wm'
import { expectEdges, expectInput, observeEdges } from './client-edges'
import { installBinary, submit } from './console'
import { openDesktop, setLayout } from './desktop'
import { PHONE } from './phone'
import { withTabZoom, zoomTab } from './tab-zoom'
import { buildWaylandResizableGuestWasm, type ShadowMargins } from './wayland-resizable'
import { test } from './workspace'

const SHADOW = { left: 40, top: 30, right: 60, bottom: 50 }
const NONE = { left: 0, top: 0, right: 0, bottom: 0 }

async function launch(page: Page, shadow?: ShadowMargins) {
  await observeEdges(page)
  const desktop = await openDesktop(page)
  const path = '/home/user/marked'
  await installBinary(page, path, await buildWaylandResizableGuestWasm(shadow, { marked: true }))
  await submit(page, path)
  await expect(page.locator('.wayland-canvas')).toBeVisible()
  return desktop
}

for (const shadow of [SHADOW, undefined]) {
  test(`the configured right and bottom stripes reach the screen ${shadow ? 'with' : 'without'} shadows`, async ({
    page,
  }) => {
    const desktop = await launch(page, shadow)
    const margins = shadow ?? NONE
    const check = async (decorated: boolean, floating = false) => {
      const box = await expectEdges(page, margins, decorated)
      await expectInput(page, box, margins, floating)
    }
    const win = page.locator('.wayland-window')
    const canvas = await win.locator('canvas').elementHandle()
    await check(true, true)
    await win.locator('.wos-win-max').click()
    await expect(win).toHaveClass(/is-maximized/)
    await check(true)
    await win.locator('.wos-win-max').click()
    await expect(win).not.toHaveClass(/is-maximized/)
    await setLayout(page, desktop, LayoutMode.Tiling)
    await check(true)
    await page.keyboard.press('Alt+Shift+KeyF')
    await expect(win).toHaveClass(/is-borderless/)
    await check(false)
    await page.keyboard.press('Alt+Shift+KeyF')
    await setLayout(page, desktop, LayoutMode.Floating)
    await check(true, true)
    expect(await canvas.evaluate((node) => node.isConnected)).toBe(true)
  })
}

test('a one-pixel tile keeps its client and regains its title on expansion', async ({ page }) => {
  const desktop = await launch(page, SHADOW)
  await setLayout(page, desktop, LayoutMode.Tiling)
  const stage = page.locator('#desktop-stage')
  for (const height of [16, 1, 200]) {
    await stage.evaluate(
      (el, pixels) => {
        el.style.flex = `0 0 ${pixels}px`
      },
      height + 2 * LayoutConst.DesktopPaddingPx,
    )
    const box = await expectEdges(page, SHADOW, true, height)
    await expectInput(page, box, SHADOW, false)
  }
})

test.describe('phone', () => {
  test.use(PHONE)
  test('the entire borderless client takes input and paint', async ({ page }) => {
    await launch(page, SHADOW)
    await expect.poll(async () => (await page.locator('.wayland-window').boundingBox())?.x).toBe(0)
    await expectInput(page, await expectEdges(page, SHADOW, false), SHADOW, false)
  })
})

for (const shadow of [SHADOW, undefined]) {
  test(`tab zoom keeps the client edges ${shadow ? 'with' : 'without'} shadows`, async ({
    browserName,
    playwright,
    baseURL,
  }) => {
    test.skip(browserName !== 'chromium', 'Tab zoom uses the Chromium extension API')
    await withTabZoom(playwright.chromium, baseURL!, async (page) => {
      const desktop = await launch(page, shadow)
      const margins = shadow ?? NONE
      await zoomTab(page, 1.25)
      await expectInput(page, await expectEdges(page, margins, true), margins, true)
      await setLayout(page, desktop, LayoutMode.Tiling)
      await expectInput(page, await expectEdges(page, margins, true), margins, false)
    })
  })
}
