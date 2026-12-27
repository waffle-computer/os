import { expect, type Locator, type Page } from '@playwright/test'
import { LayoutMode, ShellMode, WindowKind } from '../../src/wm'
import { command, installBinary, shellPid, start, submit } from './console'
import {
  FIRST_TERMINAL,
  focusWindow,
  loadDesktopModule,
  openDesktop,
  openTerminalWindow,
  windowFrame,
} from './desktop'
import {
  chooseLayout,
  desktopNotice,
  openLayoutChoice,
  openSystemMenu,
  systemButton,
  systemItem,
  task,
  taskbar,
  topBar,
} from './desktop-controls'
import { buildWaylandShmGuestWasm } from './wayland-client'
import {
  confirmBar,
  expectNoHostPrompt,
  follower,
  halted,
  mirrorReady,
  ready,
  screen,
  shellUrl,
  test,
} from './workspace'

type DesktopHandle = Awaited<ReturnType<typeof loadDesktopModule>>

/** Layout settles within a pixel of the stage once a window fills it. */
const FILL_TOLERANCE_PX = 1

async function box(locator: Locator) {
  const rect = await locator.boundingBox()
  if (!rect) throw new Error('element has no box')
  return rect
}

const exitFullscreen = (page: Page) =>
  topBar(page).getByRole('button', { name: 'Exit full screen', exact: true })

/** The title menu shows the same shortcut it announces, in symbols on macOS. */
async function expectShortcut(menu: Locator, name: string, shortcut: RegExp) {
  const item = menu.getByRole('menuitem', { name, exact: true })
  await expect(item).toHaveAccessibleDescription(shortcut)
  await expect(item.getByText(shortcut)).toBeVisible()
}

/** Whether `locator` covers the stage, to within a pixel. */
async function fillsStage(page: Page, locator: Locator): Promise<boolean> {
  const stage = await box(page.locator('#desktop-stage'))
  const rect = await box(locator)
  return [
    rect.x - stage.x,
    rect.y - stage.y,
    rect.width - stage.width,
    rect.height - stage.height,
  ].every((delta) => Math.abs(delta) <= FILL_TOLERANCE_PX)
}

async function snapshot(desktop: DesktopHandle) {
  return desktop.evaluate((d) => d.desktopSnapshot())
}

async function zIndex(page: Page, id: string): Promise<number> {
  return windowFrame(page, id).evaluate((el) => Number(getComputedStyle(el).zIndex))
}

/** The window whose frame paints over every other at its own centre. */
async function topmostAtCentre(page: Page, id: string): Promise<string | undefined> {
  return windowFrame(page, id).evaluate((el) => {
    const rect = el.getBoundingClientRect()
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
    return hit?.closest<HTMLElement>('.wos-win')?.dataset.windowId
  })
}

function disjoint(a: { x: number; y: number; width: number; height: number }, b: typeof a) {
  return (
    a.y + a.height <= b.y || b.y + b.height <= a.y || a.x + a.width <= b.x || b.x + b.width <= a.x
  )
}

/** One recovery banner, no host prompt in the console, and the banner never covers it. */
async function expectSoleBanner(page: Page, id: string) {
  const banner = confirmBar(page, id)
  await expect(banner).toBeVisible()
  await expect(confirmBar(page)).toHaveCount(1)
  await expectNoHostPrompt(page)
  await expect(page.locator('#console')).toBeVisible()
  expect(disjoint(await box(banner), await box(page.locator('#console')))).toBe(true)
}

test('Terminal 1 opens in a real window that toggles full screen', async ({ page }) => {
  const desktop = await openDesktop(page)
  const frame = windowFrame(page, FIRST_TERMINAL)
  const title = frame.locator('.wos-win-bar').getByText('Terminal 1', { exact: true })
  await expect(title).toBeVisible()
  await expect(task(page, 'Terminal')).toHaveAttribute('aria-current', 'true')
  await title.click({ button: 'right' })
  const menu = page.getByRole('menu', { name: 'Terminal', exact: true })
  await expectShortcut(menu, 'New terminal', /^(Alt\+Shift\+Enter|⌥ ⇧ ↵)$/)
  await expectShortcut(menu, 'Maximize', /^(Alt\+Shift\+M|⌥ ⇧ M)$/)
  await expectShortcut(menu, 'Full screen', /^(Alt\+Shift\+F|⌥ ⇧ F)$/)
  expect(await snapshot(desktop)).toMatchObject({
    shell: ShellMode.Desktop,
    windowIds: [FIRST_TERMINAL],
    consoleInFront: false,
  })
  const stage = await box(page.locator('#desktop-stage'))
  const windowed = await box(frame)
  expect(windowed.width).toBeLessThan(stage.width)
  expect(windowed.height).toBeLessThan(stage.height)

  await menu.getByRole('menuitem', { name: 'Full screen', exact: true }).click()
  await expect(menu).toBeHidden()
  const exit = exitFullscreen(page)
  await expect(exit).toBeVisible()
  await expect(frame).toHaveClass(/is-borderless/)
  await expect
    .poll(async () => Math.abs((await box(frame)).width - stage.width))
    .toBeLessThanOrEqual(FILL_TOLERANCE_PX)
  const input = frame.locator('.ghostty-webgpu-input')
  await expect(input).toBeFocused()
  await command(page, 'echo full', 'full')

  await exit.click()
  await expect(exit).toBeHidden()
  await expect(frame).not.toHaveClass(/is-borderless/)
  await expect.poll(async () => (await box(frame)).width).toBe(windowed.width)
  await expect(input).toBeFocused()
  await command(page, 'echo windowed', 'windowed')
})

test('full screen and maximize hold in every layout and follow layout changes', async ({
  page,
}) => {
  const desktop = await openDesktop(page)
  await openTerminalWindow(page, desktop)
  await focusWindow(page, desktop, FIRST_TERMINAL)
  const frame = windowFrame(page, FIRST_TERMINAL)
  const exit = exitFullscreen(page)

  await page.keyboard.press('Alt+Shift+F')
  await expect(exit).toBeVisible()
  for (const layout of [LayoutMode.Tiling, LayoutMode.Scrolling, LayoutMode.Floating]) {
    await chooseLayout(page, layout)
    const { dialog, option } = await openLayoutChoice(page, layout)
    await expect(option).toHaveAccessibleDescription('Current')
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await expect(exit).toBeVisible()
    await expect(frame).toHaveClass(/is-borderless/)
    await expect.poll(() => fillsStage(page, frame)).toBe(true)
    expect(await topmostAtCentre(page, FIRST_TERMINAL)).toBe(FIRST_TERMINAL)
  }

  // Leaving full screen in Tiling puts the window back in its tile.
  await chooseLayout(page, LayoutMode.Tiling)
  await exit.click()
  await expect(exit).toBeHidden()
  await expect(frame).not.toHaveClass(/is-borderless/)
  await expect.poll(() => fillsStage(page, frame)).toBe(false)
  await command(page, 'echo tiled', 'tiled')

  // Maximize works in Tiling and Scrolling too, and its control says so.
  const max = frame.getByRole('button', { name: 'Maximize', exact: true })
  const restore = frame.getByRole('button', { name: 'Restore', exact: true })
  for (const layout of [LayoutMode.Tiling, LayoutMode.Scrolling]) {
    await chooseLayout(page, layout)
    await max.click()
    await expect(restore).toBeVisible()
    await expect(frame).toContainClass('is-maximized')
    await expect(frame).not.toHaveClass(/is-borderless/)
    await expect.poll(() => fillsStage(page, frame)).toBe(true)
    expect(await topmostAtCentre(page, FIRST_TERMINAL)).toBe(FIRST_TERMINAL)
    await restore.click()
    await expect(max).toBeVisible()
    await expect(frame).not.toContainClass('is-maximized')
    await expect.poll(() => fillsStage(page, frame)).toBe(false)
  }
  await command(page, 'echo restored', 'restored')
})

/** Records which windows start a slide from now on; read back with `slidWindows`. */
async function recordSlides(page: Page): Promise<void> {
  await page.evaluate(() => {
    const slid: string[] = []
    ;(window as unknown as { slidWindows: string[] }).slidWindows = slid
    const animate = Element.prototype.animate
    Element.prototype.animate = function (this: Element, keyframes, options) {
      const first = Array.isArray(keyframes) ? keyframes[0] : undefined
      const slide = typeof first?.transform === 'string' && first.transform.startsWith('translate(')
      const id = (this as HTMLElement).dataset.windowId
      if (slide && id) slid.push(id)
      return animate.call(this, keyframes, options)
    }
  })
}

async function slidWindows(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as { slidWindows: string[] }).slidWindows)
}

/** Whether `locator` lies wholly inside the stage, to within a pixel. */
async function onStage(page: Page, locator: Locator): Promise<boolean> {
  const stage = await box(page.locator('#desktop-stage'))
  const rect = await box(locator)
  return (
    rect.x >= stage.x - FILL_TOLERANCE_PX &&
    rect.x + rect.width <= stage.x + stage.width + FILL_TOLERANCE_PX
  )
}

test('a full screen window pins the Scrolling strip under it', async ({ page }) => {
  const desktop = await openDesktop(page)
  await openTerminalWindow(page, desktop)
  const last = await openTerminalWindow(page, desktop)
  await expect.poll(async () => (await snapshot(desktop)).focusedId).toBe(last)
  const strip = page.locator('.wos-wm')
  const frame = windowFrame(page, last)
  const scrollLeft = () => strip.evaluate((el) => el.scrollLeft)

  // Switching to Scrolling centres the focused last column, so the strip scrolls.
  await chooseLayout(page, LayoutMode.Scrolling)
  await expect(strip).toHaveCSS('overflow-x', 'auto')
  await expect.poll(scrollLeft).toBeGreaterThan(0)
  await expect.poll(() => onStage(page, frame)).toBe(true)

  await page.keyboard.press('Alt+Shift+F')
  await expect(frame).toHaveClass(/is-borderless/)
  await expect(strip).toHaveCSS('overflow-x', 'hidden')
  await expect.poll(() => fillsStage(page, frame)).toBe(true)
  expect(await topmostAtCentre(page, last)).toBe(last)

  // Across layout switches the full screen window stays put: the strip moves, it never slides.
  await recordSlides(page)
  await chooseLayout(page, LayoutMode.Tiling)
  await expect.poll(scrollLeft).toBe(0)
  await chooseLayout(page, LayoutMode.Scrolling)
  await expect(strip).toHaveCSS('overflow-x', 'hidden')
  await expect.poll(scrollLeft).toBeGreaterThan(0)
  await expect.poll(() => fillsStage(page, frame)).toBe(true)
  expect(await slidWindows(page)).not.toContain(last)

  // Leaving full screen returns the window to its column, still on screen, and typing goes on
  // at once.
  await exitFullscreen(page).click()
  await expect(frame).not.toHaveClass(/is-borderless/)
  await expect(strip).toHaveCSS('overflow-x', 'auto')
  await command(page, 'echo unpinned', 'unpinned')
  expect(await onStage(page, frame)).toBe(true)
})

test('clicking any window raises it above the rest', async ({ page }) => {
  const desktop = await openDesktop(page)
  const second = await openTerminalWindow(page, desktop)
  const third = await openTerminalWindow(page, desktop)
  const ids = [FIRST_TERMINAL, second, third]
  // Each target still shows an edge from under the cascade when it is clicked.
  for (const id of [second, FIRST_TERMINAL, third]) {
    await focusWindow(page, desktop, id)
    const others = ids.filter((other) => other !== id)
    const own = await zIndex(page, id)
    for (const other of others) expect(own).toBeGreaterThan(await zIndex(page, other))
    expect(await topmostAtCentre(page, id)).toBe(id)
  }
})

test('closing the last window leaves the desktop up', async ({ page }) => {
  const desktop = await openDesktop(page)
  const notice = desktopNotice(page)
  await expect(notice).toBeHidden()
  await submit(page, 'exit')
  await expect(windowFrame(page, FIRST_TERMINAL)).toHaveCount(0)
  await expect(notice).toBeVisible()
  await expect(systemButton(page)).toBeVisible()
  await expect(taskbar(page)).toBeVisible()
  await expect(page.getByRole('status')).toHaveText('Shell ended')
  await expect(notice).toHaveText('Shell ended')
  expect(await snapshot(desktop)).toMatchObject({ windowIds: [], consoleInFront: false })

  await task(page, 'Terminal').click()
  const terminal = page.locator(`.wos-win[data-window-kind="${WindowKind.Terminal}"]`)
  await expect(terminal).toHaveCount(1)
  await expect(notice).toBeHidden()
  await expect.poll(() => screen(page), { timeout: 60_000 }).toMatch(/~ \$$/)
  await command(page, 'echo again', 'again')
})

test('the system menu steps through items by key and closes before a new terminal opens', async ({
  page,
}) => {
  const desktop = await openDesktop(page)
  const menu = await openSystemMenu(page)
  const first = systemItem(page, 'Command bar')
  const last = systemItem(page, 'Power off')
  await expect(first).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(systemItem(page, 'New terminal')).toBeFocused()
  await page.keyboard.press('End')
  await expect(last).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(first).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(last).toBeFocused()
  await page.keyboard.press('Home')
  await expect(first).toBeFocused()
  await expect(menu).toBeVisible()

  await page.keyboard.press('Escape')
  await expect(menu).toBeHidden()
  await command(page, 'echo first', 'first')

  await openSystemMenu(page)
  await page.keyboard.press('Alt+Shift+Enter')
  await expect(menu).toBeHidden()
  await expect.poll(async () => (await snapshot(desktop)).windowIds.length).toBe(2)
  const second = (await snapshot(desktop)).windowIds[1]!
  await expect.poll(async () => (await snapshot(desktop)).focusedId).toBe(second)
  await expect.poll(() => screen(page), { timeout: 60_000 }).toMatch(/~ \$$/)
  await command(page, 'echo second', 'second')
})

test("power off from the system menu halts into one banner beside the system's text", async ({
  page,
}) => {
  await openDesktop(page)
  await openSystemMenu(page)
  await systemItem(page, 'Power off').click()
  await halted(page)
  await expect(page.locator('.wos-win')).toHaveCount(0)
  await expectSoleBanner(page, 'halted')

  await expect(confirmBar(page, 'halted')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(windowFrame(page, FIRST_TERMINAL)).toBeVisible({ timeout: 60_000 })
  await ready(page)
})

test("reboot from the system menu shows the system's text on the stage, then reopens Terminal 1", async ({
  page,
}) => {
  const desktop = await openDesktop(page)
  await expect(page.locator('#console')).toBeHidden()
  const hidden = await page.evaluateHandle(() => {
    const el = document.querySelector<HTMLElement>('#console')!
    const seen: boolean[] = []
    const observer = new MutationObserver(() => seen.push(Boolean(el.hidden)))
    observer.observe(el, { attributes: true, attributeFilter: ['hidden'] })
    return seen
  })
  await openSystemMenu(page)
  await systemItem(page, 'Reboot').click()
  await expect
    .poll(() => hidden.evaluate((seen) => seen.filter((h, i) => h !== seen[i - 1])), {
      timeout: 60_000,
    })
    .toEqual([false, true])
  await expect(windowFrame(page, FIRST_TERMINAL)).toBeVisible()
  await ready(page)
  expect(await snapshot(desktop)).toMatchObject({
    windowIds: [FIRST_TERMINAL],
    focusedId: FIRST_TERMINAL,
    consoleInFront: false,
  })
  await command(page, 'echo rebooted', 'rebooted')
})

test('dismissing a Desktop copy keeps its shell alive and later windows follow the leader', async ({
  page,
}) => {
  test.setTimeout(180_000)
  const leader = await openDesktop(page)
  const shell = await shellPid(page)
  const other = await follower(page, shellUrl('/', ShellMode.Desktop))
  const frames = other.locator('.wos-win')
  await expect(frames).toHaveCount(1)
  const desktop = await loadDesktopModule(other)
  await mirrorReady(other)
  await expect.poll(() => screen(other)).toContain(`shell=${shell}\n~ $`)
  await command(other, 'echo copy=$$', `copy=${shell}`)
  await expect.poll(() => screen(page)).toContain(`copy=${shell}\n~ $`)

  // A shared terminal remains selectable, but no desktop control can launch a local one.
  const terminal = task(other, 'Terminal')
  await expect(terminal).toHaveAttribute('aria-current', 'true')
  await terminal.click({ modifiers: ['Shift'] })
  await expect(frames).toHaveCount(1)
  const menu = await openSystemMenu(other)
  await expect(systemItem(other, 'Command bar')).toBeFocused()
  for (const name of ['New terminal', 'Reboot', 'Power off'])
    await expect(systemItem(other, name)).toHaveCount(0)
  await other.keyboard.press('Escape')
  await expect(menu).toBeHidden()
  await other.keyboard.press('Alt+Shift+Enter')
  expect(await desktop.evaluate((d) => d.openNewTerminal())).toBeNull()
  await frames.getByRole('button', { name: 'Close window' }).click()
  await expect(frames).toHaveCount(0)
  await command(page, 'echo survivor=$$', `survivor=${shell}`)
  const next = await openTerminalWindow(page, leader)
  await expect(frames).toHaveCount(1)
  await expect(frames.locator('.window-title')).toHaveText(
    await windowFrame(page, next).locator('.window-title').innerText(),
  )
  await mirrorReady(other)
  await command(other, 'echo copied', 'copied')
  await windowFrame(page, next).getByRole('button', { name: 'Close window' }).click()
  await expect(frames).toHaveCount(0)
  await other.close()
  await page.bringToFront()
  await command(page, 'echo original=$$', `original=${shell}`)
})

test('Console mode presents a GUI app full screen and returns to the console', async ({ page }) => {
  await start(page)
  const desktop = await loadDesktopModule(page)
  await installBinary(page, '/home/user/wl-shm', await buildWaylandShmGuestWasm())
  await submit(page, './wl-shm')
  const win = page.locator('.wayland-window')
  await expect(win).toBeVisible()
  await expect.poll(() => snapshot(desktop)).toMatchObject({ consoleInFront: false })
  const stage = await box(page.locator('#desktop-stage'))
  await expect
    .poll(async () => Math.abs((await box(win)).width - stage.width))
    .toBeLessThanOrEqual(FILL_TOLERANCE_PX)
  await expect(page.locator('.wos-top-bar')).toHaveCount(0)
  await expect(topBar(page)).toHaveCount(0)
  await expect(taskbar(page)).toHaveCount(0)

  const other = await follower(page, shellUrl('/', ShellMode.Console))
  await mirrorReady(other)
  await expect.poll(() => screen(other)).toContain('./wl-shm')
  await expect(other.locator('.wayland-window')).toHaveCount(0)
  expect(await snapshot(await loadDesktopModule(other))).toMatchObject({
    consoleInFront: true,
    windowIds: [],
    waylandSurfaces: 0,
    gpuBindings: 0,
  })
  await other.close()
  await page.bringToFront()
  await expect(win).toBeVisible()

  // Alt+Shift+H steps back to the console and Alt+Shift+L to the app, in open order.
  await page.keyboard.press('Alt+Shift+H')
  await expect(win).toBeHidden()
  await expect
    .poll(() => snapshot(desktop))
    .toMatchObject({ consoleInFront: true, focusedId: null })
  await page.keyboard.press('Alt+Shift+L')
  await expect(win).toBeVisible()
  await expect.poll(() => snapshot(desktop)).toMatchObject({ consoleInFront: false })

  // A kiosk window has no title bar, so the close chord asks the client to quit.
  await page.keyboard.press('Alt+Shift+Q')
  await expect(win).toHaveCount(0)
  await expect.poll(() => snapshot(desktop)).toMatchObject({ consoleInFront: true, windowIds: [] })
  await expect.poll(() => screen(page)).toMatch(/~ \$$/)
  await command(page, 'echo back', 'back')

  // As on a real console, ending the console's shell powers the machine off.
  await submit(page, 'exit')
  await halted(page)
  await expectSoleBanner(page, 'halted')
})
