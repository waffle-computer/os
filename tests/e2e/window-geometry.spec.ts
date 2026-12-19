import { expect, type Locator, type Page } from '@playwright/test'
import { LayoutConst, LayoutMode, type LayoutModeValue } from '../../src/wm'
import { closeWaylandWindow, installBinary, submit } from './console'
import { FIRST_TERMINAL, focusWindow, openDesktop, windowFrame } from './desktop'
import { buildWaylandInteractiveGuestWasm } from './wayland-interactive'
import { buildWaylandResizableGuestWasm, RESIZABLE_CLIENT_SIZE } from './wayland-resizable'
import { test } from './workspace'

const SHADOW = { left: 40, top: 30, right: 60, bottom: 50 }
/** This close to the left of the stage, a window's title shows beside the first terminal. */
const CLEAR_X = 8
const TITLE = LayoutConst.TitleBarHeightPx
const OWN_FRAME = {
  width: RESIZABLE_CLIENT_SIZE.width,
  height: RESIZABLE_CLIENT_SIZE.height + TITLE,
}

async function launch(page: Page, name: string, wasm: Uint8Array): Promise<Locator> {
  const path = `/home/user/${name}`
  await installBinary(page, path, wasm)
  await submit(page, path)
  const win = page.locator('.wayland-window')
  await expect(win).toBeVisible()
  return win
}

async function setLayout(page: Page, layout: LayoutModeValue) {
  await page.locator(`.wos-top-layout[data-layout="${layout}"]`).click()
}

interface Box {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** The frame's box once it stopped moving, and the client's surface relative to its window area. */
async function settled(win: Locator): Promise<{ frame: Box; surface: Box } | null> {
  return win.evaluate((el) => {
    if (el.getAnimations().length > 0) return null
    const box = (target: Element) => {
      const { x, y, width, height } = target.getBoundingClientRect()
      return { x, y, width, height }
    }
    const body = el.querySelector('.wos-win-body')!
    const area = box(body)
    const canvas = box(el.querySelector('.wayland-canvas')!)
    const x = canvas.x - area.x - body.clientLeft
    const y = canvas.y - area.y - body.clientTop
    return { frame: box(el), surface: { x, y, width: canvas.width, height: canvas.height } }
  })
}

/** A surface whose window has the size of the frame's client area, its shadow lying outside. */
function surfaceAround(frame: { readonly width: number; readonly height: number }): Box {
  return {
    x: -SHADOW.left,
    y: -SHADOW.top,
    width: frame.width + SHADOW.left + SHADOW.right,
    height: frame.height - TITLE + SHADOW.top + SHADOW.bottom,
  }
}

/** Waits until the client has answered with a frame of a size other than `own`. */
async function expectFilled(win: Locator, own: Box) {
  await expect
    .poll(async () => {
      const now = await settled(win)
      if (!now || now.frame.width <= own.width) return 'not filled yet'
      const wanted = surfaceAround(now.frame)
      return JSON.stringify(now.surface) === JSON.stringify(wanted) ? 'filled' : now
    })
    .toBe('filled')
}

test('a window is as large as its client says, with the shadow outside', async ({ page }) => {
  const desktop = await openDesktop(page)
  const win = await launch(page, 'wl-shadow', await buildWaylandResizableGuestWasm(SHADOW))
  const settledAt = (frame: object) => ({ frame, surface: surfaceAround(OWN_FRAME) })
  await expect.poll(() => settled(win)).toMatchObject(settledAt(OWN_FRAME))
  // It opens over the terminal, which would cover all of it once focused.
  const opened = (await settled(win))!.frame
  const grip = { x: opened.x + 20, y: opened.y + TITLE / 2 }
  await page.mouse.move(grip.x, grip.y)
  await page.mouse.down()
  await page.mouse.move(grip.x + CLEAR_X - opened.x, grip.y, { steps: 4 })
  await page.mouse.up()
  await expect.poll(async () => (await settled(win))?.frame.x).toBe(CLEAR_X)
  const own = (await settled(win))!.frame
  const id = (await win.getAttribute('data-window-id'))!

  // Each focus change is a configure the client answers.
  for (let i = 0; i < 3; i++) {
    await focusWindow(page, desktop, FIRST_TERMINAL)
    await focusWindow(page, desktop, id)
  }
  for (const layout of [LayoutMode.Tiling, LayoutMode.Scrolling]) {
    await setLayout(page, layout)
    await expectFilled(win, own)
    await setLayout(page, LayoutMode.Floating)
    await expect.poll(() => settled(win)).toEqual(settledAt(own))
  }
  const title = win.locator('.wayland-title')
  await title.dblclick()
  await expectFilled(win, own)
  await title.dblclick()
  await expect.poll(() => settled(win)).toEqual(settledAt(own))

  // Nothing of the window is drawn or takes input past its frame.
  const beside = { x: own.x + own.width + SHADOW.right / 2, y: own.y + own.height / 2 }
  const hit = await page.evaluate(
    ({ x, y }) => document.elementFromPoint(x, y)?.closest('.wayland-window') ?? null,
    beside,
  )
  expect(hit).toBeNull()
  await closeWaylandWindow(page)
})

test('a size the client picks itself survives a layout trip', async ({ page }) => {
  for (const shadow of [undefined, SHADOW]) {
    await openDesktop(page)
    const win = await launch(page, 'wl-picks', await buildWaylandResizableGuestWasm(shadow))
    await expect.poll(async () => (await settled(win))?.frame).toMatchObject(OWN_FRAME)
    const { x, y } = (await settled(win))!.frame

    // The client puts its bottom right corner where it is told the press was.
    const area = (await win.locator('.wos-win-body').boundingBox())!
    await page.mouse.click(area.x + 240, area.y + 180)
    const picked = { x, y, width: 240, height: 180 + TITLE }
    await expect.poll(async () => (await settled(win))?.frame).toEqual(picked)

    await setLayout(page, LayoutMode.Tiling)
    await expect
      .poll(async () => (await settled(win))?.surface.width)
      .toBeGreaterThan(RESIZABLE_CLIENT_SIZE.width + 100)
    await setLayout(page, LayoutMode.Floating)
    await expect.poll(async () => (await settled(win))?.frame).toEqual(picked)
    await closeWaylandWindow(page)
  }
})

test('a width drag keeps the height the client chose as its text wrapped', async ({ page }) => {
  await openDesktop(page)
  const reflow = { width: OWN_FRAME.width - 40, height: RESIZABLE_CLIENT_SIZE.height + 60 }
  const guest = await buildWaylandResizableGuestWasm(undefined, { reflow })
  const win = await launch(page, 'wl-reflow', guest)
  await expect.poll(async () => (await settled(win))?.frame).toMatchObject(OWN_FRAME)
  const handle = (await win.locator('.wos-resize-e').boundingBox())!
  const x = handle.x + handle.width / 2
  const y = handle.y + handle.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  const expectSize = async (width: number) => {
    await page.mouse.move(x + width - OWN_FRAME.width, y)
    await expect
      .poll(() => win.boundingBox())
      .toMatchObject({ width, height: reflow.height + TITLE })
  }
  await expectSize(reflow.width)
  await expectSize(reflow.width - 20)
  await page.mouse.up()
  await closeWaylandWindow(page)
})

test('a popup opens against the window geometry, its own shadow outside', async ({ page }) => {
  await openDesktop(page)
  const guest = await buildWaylandInteractiveGuestWasm({
    window: { x: 6, y: 10, width: 48, height: 44 },
    popup: { x: 4, y: 3, width: 24, height: 26 },
  })
  const win = await launch(page, 'wl-popup', guest)
  const popup = page.locator('.wos-popup-layer .wayland-popup')
  await expect(popup).toBeVisible()
  // The popup hangs off the corner of a rectangle that ends where the window does.
  await expect
    .poll(async () => {
      const at = await settled(win)
      const box = await popup.boundingBox()
      const canvas = await popup.locator('.wayland-canvas').boundingBox()
      if (!at || !box || !canvas) return null
      const area = (await win.locator('.wos-win-body').boundingBox())!
      const border = await popup.evaluate((el) => el.clientLeft)
      return {
        surface: { x: at.surface.x, y: at.surface.y },
        popup: { x: box.x - area.x, y: box.y - area.y },
        popupSurface: { x: canvas.x - box.x - border, y: canvas.y - box.y - border },
      }
    })
    .toEqual({
      surface: { x: -6, y: -10 },
      popup: { x: 48, y: 44 },
      popupSurface: { x: -4, y: -3 },
    })
  await page.keyboard.press('Escape')
  await expect(popup).toHaveCount(0)
  await closeWaylandWindow(page)
})

/** Drags the resize handle `side` by (`dx`, `dy`), a small part of it in each frame. */
async function dragSlowly(page: Page, side: string, dx: number, dy: number) {
  const steps = 40
  const at = (await windowFrame(page, FIRST_TERMINAL).locator(`.wos-resize-${side}`).boundingBox())!
  const x = at.x + at.width / 2
  const y = at.y + at.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  for (let step = 1; step <= steps; step++) {
    await page.mouse.move(x + (dx * step) / steps, y + (dy * step) / steps)
    await page.evaluate(() => new Promise(requestAnimationFrame))
  }
  await page.mouse.up()
}

test('an edge that is dragged slowly ends where the pointer does', async ({ page }) => {
  await openDesktop(page)
  const win = windowFrame(page, FIRST_TERMINAL)
  await expect.poll(() => win.evaluate((el) => el.getAnimations().length)).toBe(0)
  const own = (await win.boundingBox())!

  // Less than half a pixel in each frame, where a browser reports those.
  await dragSlowly(page, 'e', -18, 0)
  await expect.poll(() => win.boundingBox()).toEqual({ ...own, width: own.width - 18 })
  await dragSlowly(page, 'w', 18, 0)
  await dragSlowly(page, 's', 0, -18)
  await expect
    .poll(() => win.boundingBox())
    .toEqual({ x: own.x + 18, y: own.y, width: own.width - 36, height: own.height - 18 })
})
