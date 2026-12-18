import { expect, type Page } from '@playwright/test'
import { LayoutConst } from '../../src/wm'
import { closeWaylandWindow, command, installBinary, sampleCanvasPixel, submit } from './console'
import { openDesktop } from './desktop'
import {
  buildCloseMidRevisionGuestWasm,
  buildDesynchronizedSubsurfaceGuestWasm,
  buildHeldSubsurfaceGuestWasm,
  buildNestedSubsurfaceGuestWasm,
  buildOutgrowingSubsurfaceGuestWasm,
  buildPopupMoveGuestWasm,
  buildPopupSubsurfaceGuestWasm,
  buildSubsurfaceMoveGuestWasm,
  buildSubsurfaceRemovalGuestWasm,
  buildSubsurfaceReshowGuestWasm,
  buildSubsurfaceUnmapGuestWasm,
  buildWindowReopenGuestWasm,
  MovesOn,
  OUTLYING,
  PICTURE_SIZE,
  POPUP_MOVE,
  POPUP_OPENS_AT,
  Removal,
  UnmapTiming,
} from './subsurface-guests'
import { closeBeforeLatchAnswer } from './worker-messages'
import { test } from './workspace'

const WINDOW_CANVAS = '.wayland-window .wayland-canvas'

interface Point {
  readonly x: number
  readonly y: number
}

/**
 * Each window and popup by its surface, with the canvases it shows from the bottom to the top:
 * their surface, the colour in their middle and their place.
 */
function shownSurfaces(page: Page): Promise<Record<string, string[]>> {
  return page.evaluate(() => {
    const colours: Record<string, string> = { '255,32,16': 'red', '16,32,255': 'blue' }
    const colourOf = (canvas: HTMLCanvasElement): string => {
      if (canvas.width === 0 || canvas.height === 0) return 'empty'
      const probe = new OffscreenCanvas(canvas.width, canvas.height).getContext('2d')!
      probe.drawImage(canvas, 0, 0)
      const [r, g, b] = probe.getImageData(canvas.width / 2, canvas.height / 2, 1, 1).data
      return colours[`${r},${g},${b}`] ?? `${r},${g},${b}`
    }
    const layersOf = (host: Element): string[] => {
      const origin = host.getBoundingClientRect()
      return Array.from(host.querySelectorAll('canvas'))
        .filter((canvas) => canvas.checkVisibility({ visibilityProperty: true }))
        .toSorted((a, b) => Number(a.style.zIndex) - Number(b.style.zIndex))
        .map((canvas) => {
          const { left, top } = canvas.getBoundingClientRect()
          const at = `${Math.round(left - origin.left)},${Math.round(top - origin.top)}`
          return `${canvas.dataset.surface} ${colourOf(canvas)} at ${at}`
        })
    }
    const hosts = Array.from(document.querySelectorAll('.wayland-surface-host'))
    return Object.fromEntries(
      hosts.map((host) => {
        const root = host.closest<HTMLElement>('[data-surface]')
        return [root?.dataset.surface ?? 'none', layersOf(host)]
      }),
    )
  })
}

async function runGuest(page: Page, guest: Uint8Array): Promise<void> {
  await openDesktop(page)
  await installBinary(page, '/home/user/wl-guest', guest)
  await submit(page, './wl-guest')
}

/** The middle of a surface's canvas, in the browser's window. */
async function centreOf(page: Page, surface: number): Promise<Point> {
  const canvas = page.locator(`.wayland-window canvas[data-surface="${surface}"]`)
  const { x, y, width, height } = (await canvas.boundingBox())!
  return { x: x + width / 2, y: y + height / 2 }
}

/** Tells the guest to go on, with a click at a place in its window that has no subsurface. */
async function clickWindow(
  page: Page,
  surface = 10,
  position: Point = { x: 8, y: 56 },
): Promise<void> {
  const canvas = page.locator(`.wayland-window .wayland-canvas[data-surface="${surface}"]`)
  await canvas.click({ position })
}

for (const removal of Object.values(Removal)) {
  test(`a subsurface whose ${removal} is destroyed leaves the screen at once`, async ({ page }) => {
    await runGuest(page, await buildSubsurfaceRemovalGuestWasm(removal))
    await expect
      .poll(() => shownSurfaces(page))
      .toEqual({ 10: ['10 red at 0,0', '13 red at 40,30'] })
    await clickWindow(page)
    await expect.poll(() => shownSurfaces(page)).toEqual({ 10: ['10 red at 0,0'] })

    await closeWaylandWindow(page)
    await command(page, 'pwd', '/home/user')
  })
}

/** The part of its surface that is the window, or `null` while its frame still moves. */
function windowArea(page: Page) {
  return page.locator('.wayland-window').evaluate((frame, titleBar) => {
    if (frame.getAnimations().length > 0) return null
    const { width, height } = frame.getBoundingClientRect()
    const body = frame.querySelector('.wos-win-body')!
    const area = body.getBoundingClientRect()
    const surface = frame.querySelector('.wayland-canvas')!.getBoundingClientRect()
    return {
      x: area.x + body.clientLeft - surface.x,
      y: area.y + body.clientTop - surface.y,
      width,
      height: height - titleBar,
    }
  }, LayoutConst.TitleBarHeightPx)
}

test('a window without a geometry of its own is as large as what it shows', async ({ page }) => {
  await runGuest(page, await buildOutgrowingSubsurfaceGuestWasm())
  const { x, y, size } = OUTLYING
  const first = { x: 0, y, width: x + size, height: PICTURE_SIZE - y }
  await expect.poll(() => windowArea(page)).toEqual(first)
  await clickWindow(page, 10, { x: 32, y: 8 })
  await expect.poll(() => windowArea(page)).toEqual({ ...first, width: x + 2 * size })
  await expect
    .poll(() => shownSurfaces(page))
    .toEqual({ 10: ['10 red at 0,0', `13 red at ${x},${y}`] })

  // The subsurface takes input outside the window's own surface. A resize handle covers its right.
  await page.locator('canvas[data-surface="13"]').hover({ position: { x: 4, y: size } })
  await page.mouse.wheel(0, 10)
  // The surface alone is smaller than the window manager makes a frame.
  const isSmall = async () => {
    const area = await windowArea(page)
    return area !== null && area.x === 0 && area.y === 0 && area.width < x
  }
  await expect.poll(isSmall).toBe(true)
  await expect.poll(() => shownSurfaces(page)).toEqual({ 10: ['10 red at 0,0'] })

  await closeWaylandWindow(page)
  await command(page, 'pwd', '/home/user')
})

test('a held pointer leaves a subsurface that goes away', async ({ page }) => {
  await runGuest(page, await buildHeldSubsurfaceGuestWasm())
  const held = '13 red at 40,30'
  await expect.poll(() => shownSurfaces(page)).toEqual({ 10: ['10 red at 0,0', held] })
  const { x, y } = await centreOf(page, 13)
  await page.mouse.move(x, y)
  await page.mouse.down()
  await expect.poll(async () => (await shownSurfaces(page))[10]).not.toContain(held)
  await page.mouse.move(x - 2, y - 2)
  await expect.poll(() => shownSurfaces(page)).toEqual({ 10: ['10 red at 0,0', '15 red at 8,40'] })
  await page.mouse.up()

  await closeWaylandWindow(page)
  await command(page, 'pwd', '/home/user')
})

test('a subsurface of a subsurface shows at its place and in its order', async ({ page }) => {
  await runGuest(page, await buildNestedSubsurfaceGuestWasm())
  const [window, child, grandchild] = ['10 red at 0,0', '13 blue at 32,8', '15 red at 36,12']
  await expect.poll(() => shownSurfaces(page)).toEqual({ 10: [window, grandchild, child] })
  await clickWindow(page)
  await expect.poll(() => shownSurfaces(page)).toEqual({ 10: [window, child, grandchild] })

  await closeWaylandWindow(page)
  await command(page, 'pwd', '/home/user')
})

test('a popup shows the subsurfaces that its first commit brings', async ({ page }) => {
  await runGuest(page, await buildPopupSubsurfaceGuestWasm())
  await expect
    .poll(() => shownSurfaces(page))
    .toEqual({
      10: ['10 red at 0,0'],
      50: ['50 red at 0,0', '13 red at 8,8', '15 blue at 12,12'],
    })
  await expect(page.locator('.wayland-popup')).toBeVisible()

  await closeWaylandWindow(page)
  await command(page, 'pwd', '/home/user')
})

/** Where the popup is, from the corner of its window. */
async function popupFromWindow(page: Page): Promise<Point> {
  const popup = (await page.locator('.wayland-popup').boundingBox())!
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

test('a subsurface that moves to another window takes its frame along', async ({ page }) => {
  await runGuest(page, await buildSubsurfaceMoveGuestWasm(MovesOn.Click))
  await expect
    .poll(() => shownSurfaces(page))
    .toEqual({ 10: ['10 red at 0,0', '13 red at 40,30'], 40: ['40 red at 0,0'] })
  await clickWindow(page, 40)
  await expect
    .poll(() => shownSurfaces(page))
    .toEqual({ 10: ['10 red at 0,0'], 40: ['40 red at 0,0', '13 red at 4,6'] })
})

test('a touch ends outside its window though its subsurface moved to another', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'only Chromium lets a test hold a finger down')
  await runGuest(page, await buildSubsurfaceMoveGuestWasm(MovesOn.Touch))
  const [first, second] = ['10 red at 0,0', '40 red at 0,0']
  await expect
    .poll(() => shownSurfaces(page))
    .toEqual({ 10: [first, '13 red at 40,30'], 40: [second] })
  // The second window opened over the subsurface, so this raises the first.
  await clickWindow(page)
  // The browser would take a drag of this length for a pan, and cancel the touch.
  await page.addStyleTag({ content: '.wayland-surface-host { touch-action: none }' })
  const devtools = await page.context().newCDPSession(page)
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', touchPoints: Point[]) =>
    devtools.send('Input.dispatchTouchEvent', { type, touchPoints })
  const { x, y } = await centreOf(page, 13)
  await touch('touchStart', [{ x, y }])
  const moved = [second, '13 red at 4,6']
  await expect.poll(() => shownSurfaces(page)).toEqual({ 10: [first], 40: moved })
  await touch('touchMove', [{ x: x + 10, y }])
  await touch('touchMove', [{ x: x + PICTURE_SIZE, y }])
  await touch('touchEnd', [])
  await expect.poll(() => shownSurfaces(page)).toEqual({ 10: [first, '15 red at 8,40'], 40: moved })
})

test('a desynchronized subsurface shows what it drew before its window placed it', async ({
  page,
}) => {
  await runGuest(page, await buildDesynchronizedSubsurfaceGuestWasm())
  await expect
    .poll(() => shownSurfaces(page))
    .toEqual({ 10: ['10 blue at 0,0', '13 blue at 40,30'] })
  await clickWindow(page)
  await expect
    .poll(() => shownSurfaces(page))
    .toEqual({ 10: ['10 blue at 0,0', '13 red at 40,30'] })

  await closeWaylandWindow(page)
  await command(page, 'pwd', '/home/user')
})

test('a window may come back with new role objects on the same surface', async ({ page }) => {
  await runGuest(page, await buildWindowReopenGuestWasm())
  const shown = { 10: ['10 red at 0,0', '13 red at 40,30'] }
  await expect.poll(() => shownSurfaces(page)).toEqual(shown)
  await clickWindow(page)
  const reopened = page.locator('.wayland-surface-host[data-toplevel="19"]')
  await expect(reopened).toBeVisible()
  await expect.poll(() => shownSurfaces(page)).toEqual(shown)

  await closeWaylandWindow(page)
  await command(page, 'pwd', '/home/user')
})

const UNMAP_CASES = [
  ['sent with that frame', UnmapTiming.SameWrite],
  ['sent right after that frame', UnmapTiming.NextWrite],
  ['sent while that frame is presented', UnmapTiming.OnRelease],
] as const

for (const [when, timing] of UNMAP_CASES) {
  test(`a window shows its last frame without the subsurface whose unmap is ${when}`, async ({
    page,
  }) => {
    await openDesktop(page)
    await installBinary(page, '/home/user/wl-sub', await buildSubsurfaceUnmapGuestWasm(timing))
    await submit(page, './wl-sub')
    await expect(page.locator('.wayland-window .wayland-title')).toHaveText('waffle-wat-subsurface')

    await expect
      .poll(() => sampleCanvasPixel(page, WINDOW_CANVAS, 32, 32))
      .toEqual([0xff, 0x20, 0x10, 0xff])
    // The unmap still applies, after the frame.
    await expect
      .poll(() => sampleCanvasPixel(page, '.wayland-subsurface-canvas', 4, 4))
      .toEqual([0, 0, 0, 0])
    await expect(page.locator('.wayland-subsurface-canvas')).toHaveCount(1)

    await closeWaylandWindow(page)
    await command(page, 'pwd', '/home/user')
  })
}

test('a subsurface hidden and shown again during its first frame keeps its place', async ({
  page,
}) => {
  await openDesktop(page)
  await installBinary(page, '/home/user/wl-reshow', await buildSubsurfaceReshowGuestWasm(40, 30))
  await submit(page, './wl-reshow')
  const subsurface = page.locator('.wayland-subsurface-canvas')
  await expect
    .poll(() => sampleCanvasPixel(page, '.wayland-subsurface-canvas', 4, 4))
    .toEqual([0x10, 0x20, 0xff, 0xff])
  await expect(subsurface).toHaveCSS('left', '40px')
  await expect(subsurface).toHaveCSS('top', '30px')

  await closeWaylandWindow(page)
  await command(page, 'pwd', '/home/user')
})

test('a window that closes while the display shows its last frame stays closed', async ({
  page,
}) => {
  await closeBeforeLatchAnswer(page)
  await openDesktop(page)
  await installBinary(page, '/home/user/wl-close', await buildCloseMidRevisionGuestWasm())
  await command(page, './wl-close', '')
  await expect.poll(() => page.evaluate(() => window.latchAnsweredAfterClose)).toBe(true)

  await command(page, 'pwd', '/home/user')
  await expect(page.locator('.wayland-window')).toHaveCount(0)
})
