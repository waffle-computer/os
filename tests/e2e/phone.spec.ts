import { expect, type Locator, type Page } from '@playwright/test'
import { PowerAction } from '@waffle-os/runtime'
import { command, installBinary, sampleCanvasPixel, screen, submit } from './console'
import { FIRST_TERMINAL, openDesktop, windowFrame } from './desktop'
import { openSystemMenu, systemButton, systemItem, task, taskbar, topBar } from './desktop-controls'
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
import { confirmBar, current, halted, test } from './workspace'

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

async function expectActiveTerminal(page: Page, id: string, title: string) {
  await expect(task(page, 'Terminal')).toHaveAttribute('aria-current', 'true')
  await expect(windowFrame(page, id)).toContainClass('is-focused')
  await expect(card(page, id)).toHaveAttribute('aria-label', title)
}

test('a phone shows one app between the status bar, handle, touch keys and taskbar', async ({
  page,
}) => {
  await openDesktop(page)
  const frame = windowFrame(page, FIRST_TERMINAL)
  await expect(appPill(page)).toBeVisible()
  await expectActiveTerminal(page, FIRST_TERMINAL, 'Terminal 1')
  await expect(taskbar(page).locator('[data-running="true"]')).toHaveCount(1)
  const bar = (await topBar(page).boundingBox())!
  const tasks = (await taskbar(page).boundingBox())!
  expect(bar.height).toBeGreaterThanOrEqual(44)
  await expect(
    topBar(page).getByRole('button', { name: /layout|tiling|scrolling|floating/i }),
  ).toHaveCount(0)
  await expect(handle(page)).toBeVisible()
  await expect(keys(page)).toBeVisible()

  const app = (await frame.boundingBox())!
  const bottom = (await handle(page).boundingBox())!
  const row = (await keys(page).boundingBox())!
  expect(app).toMatchObject({ x: 0, width: WIDTH })
  expectNear(app.y, bar.y + bar.height)
  expectNear(bottom.y, app.y + app.height)
  expectNear(bottom.y + bottom.height, row.y)
  expectNear(row.y + row.height, tasks.y)
  expectNear(tasks.y + tasks.height, PHONE.viewport.height)
  for (const target of [appPill(page), systemButton(page), task(page, 'Terminal')]) {
    const size = await target.evaluate((button) => {
      const { width, height } = button.getBoundingClientRect()
      return Math.min(width, height)
    })
    expect(size).toBeGreaterThanOrEqual(44)
  }

  // The overview icon is centred in its target, level with the apps beside it.
  const overview = await centre(appPill(page).locator('svg'))
  expectNear(overview.y, (await centre(appPill(page))).y)
  expectNear(overview.y, (await centre(task(page, 'Terminal'))).y)

  // The keys type into the app in front.
  await command(page, 'echo PHONE_KEYS_OK', 'PHONE_KEYS_OK')
  await keys(page).getByRole('button', { name: '↑', exact: true }).tap()
  await expect.poll(() => screen(page)).toMatch(/~\n❯ echo PHONE_KEYS_OK$/)
  await keys(page).getByRole('button', { name: 'Ctrl-C', exact: true }).tap()
  await expect.poll(() => screen(page)).toMatch(/PHONE_KEYS_OK\^C\n~\n❯$/)
})

test('the handle switches apps and opens the overview; cards pick, close and open apps', async ({
  page,
}) => {
  await openDesktop(page)
  await launchShm(page)
  // A Wayland app has no terminal to type into: the keys step aside for it.
  await expect(keys(page)).toBeHidden()
  await expect(taskbar(page).locator('[data-running="true"]')).toHaveCount(2)
  await expect(task(page, 'Wayland · waffle-wat-shm')).toHaveAttribute('aria-current', 'true')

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

  // The taskbar opens the overview too; flicking the Wayland card up closes its client.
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
  await expect.poll(() => screen(page), { timeout: 60_000 }).toMatch(/~\n❯$/)
  await expectActiveTerminal(page, 'terminal-2', 'Terminal 2')
  await expect(task(page, 'Terminal')).toHaveAccessibleDescription('2 windows')
  await command(page, 'echo PHONE_NEW_TERM_OK', 'PHONE_NEW_TERM_OK')
})

test('the app stays fitted above the keyboard and ignores pinch zoom', async ({ page }) => {
  await openDesktop(page)
  const resize = (height: number, offsetTop: number, scale: number) =>
    emulateVisualViewport(page, height, offsetTop, scale)
  const frame = windowFrame(page, FIRST_TERMINAL)
  const full = (await frame.boundingBox())!
  await resize(500, 0, 1)
  const tasks = (await taskbar(page).boundingBox())!
  expectNear(tasks.y + tasks.height, 500)
  await expect
    .poll(() => keys(page).evaluate((row) => row.getBoundingClientRect().bottom))
    .toBe(tasks.y)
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
  // The overview takes the keyboard from the system menu.
  const menu = await openSystemMenu(page)
  await page.keyboard.press('Alt+Shift+O')
  await expect.poll(async () => (await snapshot(page)).overviewOpen).toBe(true)
  await expect(menu).toBeHidden()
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
  await expect.poll(() => screen(page), { timeout: 60_000 }).toMatch(/~\n❯$/)
  await expectActiveTerminal(page, 'terminal-2', 'Terminal 2')
  await expect(task(page, 'Terminal')).toHaveAccessibleDescription('2 windows')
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

test('closing the last app clears the active task and leaves an empty overview', async ({
  page,
}) => {
  await openDesktop(page)
  const terminal = task(page, 'Terminal')
  await expect(terminal).toHaveAttribute('aria-current', 'true')
  await expect(terminal).toHaveAttribute('data-running', 'true')
  await submit(page, 'exit')
  await expect(windowFrame(page, FIRST_TERMINAL)).toHaveCount(0)
  await expect(handle(page)).toBeHidden()
  await expect(terminal).toBeVisible()
  await expect(taskbar(page).locator('[aria-current="true"], [data-running="true"]')).toHaveCount(0)
  await appPill(page).tap()
  await expect(glass(page)).toBeVisible()
  await expect(glass(page).locator('[data-card-id]')).toHaveCount(0)
  await expect(glass(page).getByRole('button', { name: 'New terminal' })).toBeEnabled()
})

test('the phone system menu leaves the overview and powers off the desktop', async ({ page }) => {
  await openDesktop(page)
  await appPill(page).tap()
  await expect(glass(page)).toBeVisible()
  await systemButton(page).tap()
  await expect(glass(page)).toBeHidden()
  await systemItem(page, 'Power off').tap()
  await halted(page)
  await expect(confirmBar(page, 'halted')).toBeFocused()
})

test('powering off with the overview open closes it and leaves it shut', async ({ page }) => {
  await openDesktop(page)
  const session = await current(page)
  await page.keyboard.press('Alt+Shift+O')
  await expect.poll(async () => (await snapshot(page)).overviewOpen).toBe(true)
  await expect(glass(page)).toBeVisible()
  // Opening the system menu already closes the cards. Ask init to stop with them still open.
  await session.evaluate((s, action) => s.requestPowerAction(action), PowerAction.PowerOff)
  await halted(page)
  await expect(glass(page)).toBeHidden()
  await expect.poll(async () => (await snapshot(page)).overviewOpen).toBe(false)
  await page.keyboard.press('Alt+Shift+O')
  expect((await snapshot(page)).overviewOpen).toBe(false)
  await expect(confirmBar(page, 'halted')).toBeFocused()
})
