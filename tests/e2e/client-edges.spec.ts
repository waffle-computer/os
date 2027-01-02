import { expect, type Page } from '@playwright/test'
import { LayoutConst, LayoutMode } from '../../src/wm'
import { expectEdges, expectInput, observeEdges, phoneWindow } from './client-edges'
import { installBinary, submit } from './console'
import { openDesktop, setLayout } from './desktop'
import { expectNoDrag, held } from './drag'
import { PHONE } from './phone'
import { withTabZoom, zoomTab } from './tab-zoom'
import { titleHeights } from './title-height'
import { buildWaylandResizableGuestWasm, type ShadowMargins } from './wayland-resizable'
import { test } from './workspace'

const SHADOW = { left: 40, top: 30, right: 60, bottom: 50 }
const NONE = { left: 0, top: 0, right: 0, bottom: 0 }

async function launch(page: Page, shadow?: ShadowMargins, minHeight?: number) {
  await observeEdges(page)
  const desktop = await openDesktop(page)
  const path = '/home/user/marked'
  await installBinary(
    page,
    path,
    await buildWaylandResizableGuestWasm(shadow, { marked: true, minHeight }),
  )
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
    await win.getByRole('button', { name: 'Maximize', exact: true }).click()
    await expect(win).toHaveClass(/is-maximized/)
    await check(true)
    await win.getByRole('button', { name: 'Restore', exact: true }).click()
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

for (const titleBarHeightPx of [1, 4, 44]) {
  test(`a ${titleBarHeightPx} px title keeps the first row free and can be dragged`, async ({
    page,
  }) => {
    await titleHeights(page, titleBarHeightPx)
    await launch(page, SHADOW)
    const box = await expectEdges(page, SHADOW, true, { titleBarHeightPx })
    await expectInput(page, box, SHADOW, true)
    const win = page.locator('.wayland-window')
    const top = box.y - titleBarHeightPx
    const center = box.x + box.width / 2
    const hover = async (x: number, y: number, part: string) => {
      await page.mouse.move(x, y)
      await expect(win.locator(`.wos-${part}:hover`)).toHaveCount(1)
    }
    await hover(box.x + 8, top, 'resize-nw')
    await hover(box.x + box.width - 8, top, 'resize-ne')
    if (titleBarHeightPx > 1) await hover(center, top, 'resize-n')
    const grab = top + Math.floor(titleBarHeightPx / 2)
    await hover(center, grab, 'win-bar')
    await page.mouse.down()
    await page.mouse.move(center + 30, grab + 10, { steps: 4 })
    await expect(held(page)).toHaveCount(1)
    await page.mouse.up()
    const x = box.x + 30
    const y = top + 10
    await expect
      .poll(() => win.boundingBox())
      .toEqual({
        x,
        y,
        width: box.width,
        height: box.height + titleBarHeightPx,
      })
    const corner = x + box.width - 8
    await hover(corner, y, 'resize-ne')
    await page.mouse.down()
    await page.mouse.move(corner + 16, y - 8)
    await page.mouse.up()
    const resized = await expectEdges(page, SHADOW, true, {
      titleBarHeightPx,
      frameHeight: box.height + titleBarHeightPx + 8,
    })
    expect(resized).toEqual({
      x,
      y: y + titleBarHeightPx - 8,
      width: box.width + 16,
      height: box.height + 8,
    })
  })
}

for (const [titleBarHeightPx, minHeight] of [
  [1, 5],
  [4, 4],
] as const) {
  test(`bottom grips stay below a ${titleBarHeightPx} px title on a ${minHeight} px client`, async ({
    page,
  }) => {
    await titleHeights(page, titleBarHeightPx)
    await launch(page, SHADOW, minHeight)
    const check = (height: number) =>
      expectEdges(page, SHADOW, true, { titleBarHeightPx, frameHeight: titleBarHeightPx + height })
    await check(240)
    for (let step = 0; step < 4; step++) await page.keyboard.press('Alt+Shift+BracketLeft')
    const box = await check(minHeight)
    const win = page.locator('.wayland-window')
    const center = box.x + box.width / 2
    const grab = box.y - Math.ceil(titleBarHeightPx / 2)
    await page.mouse.move(center, grab)
    await page.mouse.down()
    await page.mouse.move(center + 30, grab, { steps: 4 })
    await page.mouse.up()
    const x = box.x + 30
    await expect.poll(async () => (await win.boundingBox())?.x).toBe(x)
    await expectNoDrag(page)
    for (const side of ['sw', 's', 'se']) {
      const grip = await win.locator(`.wos-resize-${side}`).boundingBox()
      expect(grip?.y).toBe(box.y)
    }
    const bottom = box.y + minHeight - 1
    await page.mouse.move(center + 30, bottom)
    await page.mouse.down()
    await page.mouse.move(center + 30, bottom + 16)
    await page.mouse.up()
    expect(await check(minHeight + 16)).toEqual({ ...box, x, height: minHeight + 16 })
  })
}

test('a client under a 200 px title grows on the first step after reaching one row', async ({
  page,
}) => {
  const titleBarHeightPx = 200
  await titleHeights(page, titleBarHeightPx)
  await launch(page, SHADOW)
  const check = (height: number) =>
    expectEdges(page, SHADOW, true, { titleBarHeightPx, frameHeight: titleBarHeightPx + height })
  await check(240)
  const shorter = () => page.keyboard.press('Alt+Shift+BracketLeft')
  for (let step = 0; step < 4; step++) await shorter()
  await check(1)
  await shorter()
  await shorter()
  await page.keyboard.press('Alt+Shift+BracketRight')
  await check(65)
})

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
    const box = await expectEdges(page, SHADOW, true, { frameHeight: height })
    await expectInput(page, box, SHADOW, false)
  }
})

async function expectPhoneArrival(page: Page) {
  let pageErrors = 0
  page.on('pageerror', () => pageErrors++)
  await launch(page, SHADOW)
  let last: ReturnType<typeof phoneWindow> | null = null
  let pending = false
  const readX = async () => {
    pending = true
    try {
      last = await page.evaluate(phoneWindow)
    } finally {
      pending = false
    }
    expect(last.windows).toBeLessThanOrEqual(1)
    return last.box?.x
  }
  try {
    await expect.poll(readX).toBe(0)
  } catch (cause) {
    // A stalled renderer cannot answer a second request for diagnostics.
    throw new Error(`Phone window arrival ${JSON.stringify({ pending, pageErrors, last })}`, {
      cause,
    })
  }
}

test.describe('phone', () => {
  test.use(PHONE)
  test('the entire borderless client takes input and paint', async ({ page }) => {
    await expectPhoneArrival(page)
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
