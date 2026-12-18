import { expect, type Locator, type Page } from '@playwright/test'
import { LauncherItem } from '../../src/ui/shell/launcher'
import { command, installBinary, sampleCanvasPixel, screen, submit } from './console'
import { FIRST_TERMINAL, openDesktop, windowFrame } from './desktop'
import {
  appPill,
  card,
  centre,
  drag,
  expectCentred,
  expectNear,
  FLICK,
  glass,
  handle,
  keys,
  PHONE,
  restingBox,
  SLOW,
  snapshot,
  swipeHandle,
  visiblePart,
  WIDTH,
} from './phone'
import { SLOW_TAPS } from './touch'
import { emulateVisualViewport } from './viewport'
import { buildWaylandShmGuestWasm } from './wayland-client'
import { confirmBar, halted, test } from './workspace'

test.use(PHONE)
test.use(SLOW_TAPS)

const WAYLAND = '.wayland-window'
const SHM_RED = [0xff, 0x20, 0x10, 0xff]

async function launchShm(page: Page): Promise<void> {
  await installBinary(page, '/home/user/wl-shm', await buildWaylandShmGuestWasm())
  await submit(page, './wl-shm')
  await expect(page.locator(WAYLAND)).toBeVisible()
  await expect
    .poll(() => sampleCanvasPixel(page, `${WAYLAND} .wayland-canvas`, 32, 32))
    .toEqual(SHM_RED)
}

test('a phone shows one app under a status bar, with the handle and touch keys below it', async ({
  page,
}) => {
  await openDesktop(page)
  const frame = windowFrame(page, FIRST_TERMINAL)
  await expect(appPill(page)).toBeVisible()
  await expect(appPill(page)).toContainText('Terminal 1')
  await expect(appPill(page).locator('.wos-top-app-count')).toHaveText('1')
  const bar = (await page.locator('.wos-top-bar').boundingBox())!
  expect(bar.height).toBeGreaterThanOrEqual(44)
  await expect(page.locator('.wos-top-bar [data-action="layout"]').first()).toBeHidden()
  await expect(handle(page)).toBeVisible()
  await expect(keys(page)).toBeVisible()

  const app = (await frame.boundingBox())!
  const bottom = (await handle(page).boundingBox())!
  const row = (await keys(page).boundingBox())!
  expect(app).toMatchObject({ x: 0, width: WIDTH })
  expectNear(app.y, bar.y + bar.height)
  expectNear(bottom.y, app.y + app.height)
  expectNear(bottom.y + bottom.height, row.y)
  for (const target of [appPill(page), page.locator('.wos-top-launcher')]) {
    const box = (await target.boundingBox())!
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44)
  }

  // The pill is drawn in the middle of its target, level with the buttons beside it.
  const pill = await centre(appPill(page).locator('.wos-top-app-face'))
  expectNear(pill.y, (await centre(page.locator('.wos-top-launcher'))).y)

  // The keys type into the app in front.
  await command(page, 'echo PHONE_KEYS_OK', 'PHONE_KEYS_OK')
  await keys(page).getByRole('button', { name: '↑', exact: true }).tap()
  await expect.poll(() => screen(page)).toMatch(/~ \$ echo PHONE_KEYS_OK$/)
  await keys(page).getByRole('button', { name: 'Ctrl-C', exact: true }).tap()
  await expect.poll(() => screen(page)).toMatch(/PHONE_KEYS_OK\^C\n~ \$$/)
})

test('the handle switches apps and opens the overview; cards pick, close and open apps', async ({
  page,
}) => {
  await openDesktop(page)
  await launchShm(page)
  // A Wayland app has no terminal to type into: the keys step aside for it.
  await expect(keys(page)).toBeHidden()
  await expect(appPill(page).locator('.wos-top-app-count')).toHaveText('2')

  // Swiping right goes to the app on the left; the Wayland client lives on behind it.
  await swipeHandle(page, 240, 0)
  await expect.poll(async () => (await snapshot(page)).focusedId).toBe(FIRST_TERMINAL)
  await expect(page.locator(WAYLAND)).toBeHidden()
  await expect(keys(page)).toBeVisible()
  await swipeHandle(page, -240, 0)
  await expect.poll(async () => (await snapshot(page)).focusedId).toMatch(/^wl-/)
  await expect(page.locator(WAYLAND)).toBeVisible()
  await expect
    .poll(() => sampleCanvasPixel(page, `${WAYLAND} .wayland-canvas`, 32, 32))
    .toEqual(SHM_RED)

  // A slow drag up opens the overview: every app is a card, and the windows take no input.
  await swipeHandle(page, 0, -360)
  await expect.poll(async () => (await snapshot(page)).overviewOpen).toBe(true)
  await expect(glass(page)).toBeVisible()
  await expect(glass(page).locator('[data-card-id]')).toHaveCount(2)
  await expect(windowFrame(page, FIRST_TERMINAL)).toHaveAttribute('inert', '')
  await expect(handle(page)).toBeHidden()
  await expect(keys(page)).toBeHidden()

  // The strip pans to the app on the left, and tapping its card zooms back into it.
  const strip = await centre(glass(page))
  await drag(page, '.wos-overview', strip, { ...SLOW, to: { x: strip.x + 200, y: strip.y } })
  await expect
    .poll(async () => Math.round((await centre(card(page, FIRST_TERMINAL))).x))
    .toBe(WIDTH / 2)
  await card(page, FIRST_TERMINAL).tap()
  await expect.poll(async () => (await snapshot(page)).overviewOpen).toBe(false)
  await expect.poll(async () => (await snapshot(page)).focusedId).toBe(FIRST_TERMINAL)
  await expect(windowFrame(page, FIRST_TERMINAL)).not.toHaveAttribute('inert', '')
  // Terminal 1 runs the Wayland client in the foreground: its input takes the keyboard back.
  await expect(windowFrame(page, FIRST_TERMINAL).locator('.ghostty-webgpu-input')).toBeFocused()

  // The app pill opens the overview too; flicking the Wayland card up closes its client.
  await appPill(page).tap()
  await expect(glass(page)).toBeVisible()
  const wayland = glass(page).locator('[data-card-id]:not([data-card-id^="terminal-"])')
  const waylandCard = `.wos-overview [data-card-id="${await wayland.getAttribute('data-card-id')}"]`
  const from = await visiblePart(wayland)
  await drag(page, waylandCard, from, { ...FLICK, to: { x: from.x, y: from.y - 320 } })
  await expect(page.locator(WAYLAND)).toHaveCount(0)
  await expect(glass(page).locator('[data-card-id]')).toHaveCount(1)
  await expect.poll(async () => (await snapshot(page)).overviewOpen).toBe(true)

  // + Term, peeking in after the last card, opens a terminal in front.
  const plus = await visiblePart(glass(page).locator('[data-action="new-terminal"]'))
  await page.touchscreen.tap(plus.x, plus.y)
  await expect.poll(async () => (await snapshot(page)).windowIds.length).toBe(2)
  await expect.poll(async () => (await snapshot(page)).overviewOpen).toBe(false)
  await expect.poll(() => screen(page), { timeout: 60_000 }).toMatch(/~ \$$/)
  await expect(appPill(page)).toContainText('Terminal 2')
  await command(page, 'echo PHONE_NEW_TERM_OK', 'PHONE_NEW_TERM_OK')
})

test('the app stays fitted above the keyboard and ignores pinch zoom', async ({ page }) => {
  await openDesktop(page)
  const resize = (height: number, offsetTop: number, scale: number) =>
    emulateVisualViewport(page, height, offsetTop, scale)
  const frame = windowFrame(page, FIRST_TERMINAL)
  const full = (await frame.boundingBox())!
  await resize(500, 0, 1)
  await expect
    .poll(
      async () => (await keys(page).boundingBox())!.y + (await keys(page).boundingBox())!.height,
    )
    .toBe(500)
  // The keys move with the page; the window follows in the window manager's next frame.
  await expect.poll(async () => (await frame.boundingBox())!.height).toBeLessThan(full.height)
  const fitted = (await frame.boundingBox())!
  const bottom = (await handle(page).boundingBox())!
  expectNear(bottom.y, fitted.y + fitted.height)
  expectNear(bottom.y + bottom.height, (await keys(page).boundingBox())!.y)
  await command(page, 'echo FITTED_OK', 'FITTED_OK')

  const before = await page.locator('main').boundingBox()
  await resize(320, 90, 2)
  expect(await page.locator('main').boundingBox()).toEqual(before)
  await resize(844, 0, 1)
  await expect.poll(async () => (await frame.boundingBox())!.height).toBe(full.height)
})

test('Alt+Shift+O and Escape open and close the overview from a keyboard', async ({ page }) => {
  await openDesktop(page)
  // The overview comes forward over an open launcher, which closes first.
  await page.locator('.wos-top-launcher').click()
  await expect(page.locator('.wos-launcher')).toBeVisible()
  await page.keyboard.press('Alt+Shift+O')
  await expect.poll(async () => (await snapshot(page)).overviewOpen).toBe(true)
  await expect(page.locator('.wos-launcher')).toBeHidden()
  await expect(card(page, FIRST_TERMINAL)).toBeFocused()
  await page.keyboard.press('Escape')
  await expect.poll(async () => (await snapshot(page)).overviewOpen).toBe(false)
  await expect.poll(async () => (await snapshot(page)).focusedId).toBe(FIRST_TERMINAL)
  await command(page, 'echo KEYBOARD_OVERVIEW_OK', 'KEYBOARD_OVERVIEW_OK')

  // A new terminal opened from the overview takes the screen.
  await page.keyboard.press('Alt+Shift+O')
  await expect.poll(async () => (await snapshot(page)).overviewOpen).toBe(true)
  await page.keyboard.press('Alt+Shift+Enter')
  await expect.poll(async () => (await snapshot(page)).windowIds.length).toBe(2)
  await expect.poll(async () => (await snapshot(page)).overviewOpen).toBe(false)
  await expect(glass(page)).toBeHidden()
  await expect.poll(() => screen(page), { timeout: 60_000 }).toMatch(/~ \$$/)
  await expect(appPill(page)).toContainText('Terminal 2')
})

test('moving focus to a card off the screen brings it to the middle, with its window', async ({
  page,
}) => {
  await openDesktop(page)
  await page.keyboard.press('Alt+Shift+Enter')
  await expect.poll(async () => (await snapshot(page)).windowIds.length).toBe(2)
  const front = 'terminal-2'
  await expect.poll(async () => (await snapshot(page)).focusedId).toBe(front)
  const plus = glass(page).locator('[data-action="new-terminal"]')
  const expectInPlace = async (locator: Locator) => {
    await expectCentred(locator)
    // The card buttons stay over the windows they stand for.
    for (const id of [FIRST_TERMINAL, front]) {
      const button = await restingBox(card(page, id))
      const frame = (await windowFrame(page, id).boundingBox())!
      expectNear(button.x, frame.x)
      expectNear(button.y, frame.y)
    }
  }

  await page.keyboard.press('Alt+Shift+O')
  await expect(card(page, front)).toBeFocused()
  await expectInPlace(card(page, front))
  await plus.focus()
  await expectInPlace(plus)
  await card(page, FIRST_TERMINAL).focus()
  await expectInPlace(card(page, FIRST_TERMINAL))
  // Two cards away, + Term is wholly off the screen.
  await plus.focus()
  await expectInPlace(plus)

  await page.keyboard.press('Escape')
  await expect(glass(page)).toBeHidden()
  await page.keyboard.press('Alt+Shift+O')
  await expect(card(page, front)).toBeFocused()
  await expectInPlace(card(page, front))
})

test('the console button keeps the right edge of the status bar with no app open', async ({
  page,
}) => {
  await openDesktop(page)
  const consoleButton = page.locator('.wos-top-console')
  await expect(appPill(page)).toBeVisible()
  const withApp = (await consoleButton.boundingBox())!
  await submit(page, 'exit')
  await expect(windowFrame(page, FIRST_TERMINAL)).toHaveCount(0)
  await expect(appPill(page)).toBeHidden()
  expect(await consoleButton.boundingBox()).toEqual(withApp)
})

test('the overview belongs to a live shell: powering off closes it, and it stays shut', async ({
  page,
}) => {
  await openDesktop(page)
  await page.keyboard.press('Alt+Shift+O')
  await expect.poll(async () => (await snapshot(page)).overviewOpen).toBe(true)
  await page.locator('.wos-top-launcher').click()
  await page.locator(`.wos-launcher-item[data-item="${LauncherItem.PowerOff}"]`).click()
  await halted(page)
  await expect.poll(async () => (await snapshot(page)).overviewOpen).toBe(false)
  await page.keyboard.press('Alt+Shift+O')
  expect((await snapshot(page)).overviewOpen).toBe(false)
  await expect(confirmBar(page, 'halted')).toBeFocused()
})
