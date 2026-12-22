import { expect, type Locator, type Page } from '@playwright/test'
import { LayoutMode, ShellMode, WindowKind, type LayoutModeValue } from '../../src/wm'
import { LauncherItem } from '../../src/ui/shell/launcher'
import { command, installBinary, shellPid, start, submit } from './console'
import {
  FIRST_TERMINAL,
  focusWindow,
  loadDesktopModule,
  openDesktop,
  openTerminalWindow,
  windowFrame,
} from './desktop'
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

function launcherItem(page: Page, item: string) {
  return page.locator(`.wos-launcher-item[data-item="${item}"]`)
}

/** The `data-item` of the focused launcher item. */
function focusedItem(page: Page): Promise<string | undefined> {
  return page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.item)
}

/** A control's tooltip names its shortcut: in symbols on macOS, spelled out elsewhere. */
async function expectShortcutTitle(
  locator: Locator,
  text: string,
  shortcut: { readonly spelled: string; readonly symbols: string },
) {
  const titles = [`${text} (${shortcut.spelled})`, `${text} (${shortcut.symbols})`]
  expect(titles).toContain(await locator.getAttribute('title'))
}

function layoutButton(page: Page, layout: LayoutModeValue) {
  return page.locator(`.wos-top-layout[data-layout="${layout}"]`)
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
  await expect(frame.locator('.wos-win-title')).toHaveText('Terminal 1')
  await expect(page.locator('.wos-top-title')).toHaveText('Terminal 1')
  await expectShortcutTitle(frame.locator('.wos-win-max'), 'Maximize', {
    spelled: 'Alt+Shift+M',
    symbols: '⌥ ⇧ M',
  })
  await expectShortcutTitle(frame.locator('.wos-win-fullscreen'), 'Full screen', {
    spelled: 'Alt+Shift+F',
    symbols: '⌥ ⇧ F',
  })
  expect(await snapshot(desktop)).toMatchObject({
    shell: ShellMode.Desktop,
    windowIds: [FIRST_TERMINAL],
    consoleInFront: false,
  })
  const stage = await box(page.locator('#desktop-stage'))
  const windowed = await box(frame)
  expect(windowed.width).toBeLessThan(stage.width)
  expect(windowed.height).toBeLessThan(stage.height)

  await frame.locator('.wos-win-fullscreen').click()
  const exit = page.locator('.wos-top-exit-fullscreen')
  await expect(exit).toBeVisible()
  await expect(frame).toHaveClass(/is-borderless/)
  await expect
    .poll(async () => Math.abs((await box(frame)).width - stage.width))
    .toBeLessThanOrEqual(FILL_TOLERANCE_PX)
  await command(page, 'echo full', 'full')

  await exit.click()
  await expect(exit).toBeHidden()
  await expect(frame).not.toHaveClass(/is-borderless/)
  await expect.poll(async () => (await box(frame)).width).toBe(windowed.width)
  await command(page, 'echo windowed', 'windowed')
})

test('full screen and maximize hold in every layout and follow layout changes', async ({
  page,
}) => {
  const desktop = await openDesktop(page)
  await openTerminalWindow(page, desktop)
  await focusWindow(page, desktop, FIRST_TERMINAL)
  const frame = windowFrame(page, FIRST_TERMINAL)
  const exit = page.locator('.wos-top-exit-fullscreen')

  await frame.locator('.wos-win-fullscreen').click()
  for (const layout of [LayoutMode.Tiling, LayoutMode.Scrolling, LayoutMode.Floating]) {
    await layoutButton(page, layout).click()
    await expect(layoutButton(page, layout)).toHaveAttribute('aria-pressed', 'true')
    await expect(exit).toBeVisible()
    await expect(frame).toHaveClass(/is-borderless/)
    await expect.poll(() => fillsStage(page, frame)).toBe(true)
    expect(await topmostAtCentre(page, FIRST_TERMINAL)).toBe(FIRST_TERMINAL)
  }

  // Leaving full screen in Tiling puts the window back in its tile.
  await layoutButton(page, LayoutMode.Tiling).click()
  await exit.click()
  await expect(exit).toBeHidden()
  await expect(frame).not.toHaveClass(/is-borderless/)
  await expect.poll(() => fillsStage(page, frame)).toBe(false)
  await command(page, 'echo tiled', 'tiled')

  // Maximize works in Tiling and Scrolling too, and its control says so.
  const max = frame.locator('.wos-win-max')
  for (const layout of [LayoutMode.Tiling, LayoutMode.Scrolling]) {
    await layoutButton(page, layout).click()
    await max.click()
    await expect(max).toHaveAttribute('aria-pressed', 'true')
    await expect(frame).not.toHaveClass(/is-borderless/)
    await expect.poll(() => fillsStage(page, frame)).toBe(true)
    expect(await topmostAtCentre(page, FIRST_TERMINAL)).toBe(FIRST_TERMINAL)
    await max.click()
    await expect(max).toHaveAttribute('aria-pressed', 'false')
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
  await layoutButton(page, LayoutMode.Scrolling).click()
  await expect(strip).toHaveCSS('overflow-x', 'auto')
  await expect.poll(scrollLeft).toBeGreaterThan(0)
  await expect.poll(() => onStage(page, frame)).toBe(true)

  await frame.locator('.wos-win-fullscreen').click()
  await expect(frame).toHaveClass(/is-borderless/)
  await expect(strip).toHaveCSS('overflow-x', 'hidden')
  await expect.poll(() => fillsStage(page, frame)).toBe(true)
  expect(await topmostAtCentre(page, last)).toBe(last)

  // Across layout switches the full screen window stays put: the strip moves, it never slides.
  await recordSlides(page)
  await layoutButton(page, LayoutMode.Tiling).click()
  await expect.poll(scrollLeft).toBe(0)
  await layoutButton(page, LayoutMode.Scrolling).click()
  await expect(strip).toHaveCSS('overflow-x', 'hidden')
  await expect.poll(scrollLeft).toBeGreaterThan(0)
  await expect.poll(() => fillsStage(page, frame)).toBe(true)
  expect(await slidWindows(page)).not.toContain(last)

  // Leaving full screen returns the window to its column, still on screen, and typing goes on
  // at once.
  await page.locator('.wos-top-exit-fullscreen').click()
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
  const hint = page.locator('.wos-desktop-hint')
  await expect(hint).toBeHidden()
  await submit(page, 'exit')
  await expect(windowFrame(page, FIRST_TERMINAL)).toHaveCount(0)
  await expect(hint).toBeVisible()
  await expect(page.locator('.wos-top-bar')).toBeVisible()
  await expect(page.getByRole('status')).toHaveText('Shell ended')
  expect(await snapshot(desktop)).toMatchObject({ windowIds: [], consoleInFront: false })

  await hint.getByRole('button', { name: 'New terminal' }).click()
  const terminal = page.locator(`.wos-win[data-window-kind="${WindowKind.Terminal}"]`)
  await expect(terminal).toHaveCount(1)
  await expect(hint).toBeHidden()
  await expect.poll(() => screen(page), { timeout: 60_000 }).toMatch(/~ \$$/)
  await command(page, 'echo again', 'again')
})

test('the console drops down from the top bar and Alt+Shift+C', async ({ page }) => {
  const desktop = await openDesktop(page)
  const toggle = page.locator('.wos-top-console')
  const panel = page.locator('#console')
  await expect(panel).toBeHidden()
  await expectShortcutTitle(toggle, 'Console', { spelled: 'Alt+Shift+C', symbols: '⌥ ⇧ C' })
  await expectShortcutTitle(page.locator('.wos-top-new-term'), 'New terminal', {
    spelled: 'Alt+Shift+Enter',
    symbols: '⌥ ⇧ ↵',
  })

  await toggle.click()
  await expect(panel).toBeVisible()
  await expect(toggle).toHaveAttribute('aria-pressed', 'true')
  expect(await snapshot(desktop)).toMatchObject({ consoleOpen: true, consoleInFront: true })
  await expect.poll(() => screen(page)).toContain('Waffle OS (wasm32-wasi)')
  await command(page, 'echo from-console', 'from-console')

  await page.keyboard.press('Alt+Shift+C')
  await expect(panel).toBeHidden()
  await expect
    .poll(() => snapshot(desktop))
    .toMatchObject({
      consoleOpen: false,
      focusedId: FIRST_TERMINAL,
    })
  await command(page, 'echo from-window', 'from-window')

  await page.keyboard.press('Alt+Shift+C')
  await expect(panel).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(panel).toBeHidden()
  await expect(toggle).toHaveAttribute('aria-pressed', 'false')
})

test('a new terminal opens in front of the console panel, however it is asked for', async ({
  page,
}) => {
  test.setTimeout(180_000)
  const desktop = await openDesktop(page)
  const panel = page.locator('#console')
  const status = page.getByRole('status')
  await page.keyboard.press('Alt+Shift+C')
  await expect(panel).toBeVisible()
  await expect(status).toContainText('Ready')
  await submit(page, 'exit')
  await expect(status).toHaveText('Shell ended')
  await page.keyboard.press('Alt+Shift+C')
  await expect(panel).toBeHidden()

  const requests = [
    () => page.keyboard.press('Alt+Shift+Enter'),
    // A press outside the panel closes it by itself. The keyboard does not.
    () => page.locator('.wos-top-new-term').press('Enter'),
    async () => {
      await page.locator('.wos-top-launcher').press('Enter')
      await expect.poll(() => focusedItem(page)).toBe(LauncherItem.NewTerminal)
      await page.keyboard.press('Enter')
    },
  ]
  for (const [index, request] of requests.entries()) {
    const id = `terminal-${index + 2}`
    await page.keyboard.press('Alt+Shift+C')
    await expect(panel).toBeVisible()
    await expect(status).toHaveText('Shell ended')
    await request()
    await expect(windowFrame(page, id)).toBeVisible()
    await expect(panel).toBeHidden()
    expect(await snapshot(desktop)).toMatchObject({ focusedId: id, consoleInFront: false })
    await ready(page)
    await command(page, `echo from-${id}`, `from-${id}`)
  }
})

test('a click on a window gives it the keyboard with the launcher open over the console panel', async ({
  page,
}) => {
  const desktop = await openDesktop(page)
  const panel = page.locator('#console')
  await page.keyboard.press('Alt+Shift+C')
  await expect(panel).toBeVisible()
  await page.locator('.wos-top-launcher').press('Enter')
  await expect(page.locator('.wos-launcher')).toBeVisible()
  await expect(panel).toBeVisible()

  await focusWindow(page, desktop, FIRST_TERMINAL)
  await expect(page.locator('.wos-launcher')).toBeHidden()
  await expect(panel).toBeHidden()
  await ready(page)
  await command(page, 'echo picked', 'picked')
})

test('the launcher steps through items by key; chords close it first', async ({ page }) => {
  const desktop = await openDesktop(page)
  const launcher = page.locator('.wos-launcher')
  const panel = page.locator('#console')

  await page.locator('.wos-top-launcher').click()
  await expect(launcher).toBeVisible()
  await expect.poll(() => focusedItem(page)).toBe(LauncherItem.NewTerminal)
  await page.keyboard.press('ArrowDown')
  expect(await focusedItem(page)).toBe(LauncherItem.Console)
  await page.keyboard.press('End')
  expect(await focusedItem(page)).toBe(LauncherItem.PowerOff)
  await page.keyboard.press('ArrowDown')
  expect(await focusedItem(page)).toBe(LauncherItem.NewTerminal)
  await page.keyboard.press('ArrowUp')
  expect(await focusedItem(page)).toBe(LauncherItem.PowerOff)
  await page.keyboard.press('Home')
  expect(await focusedItem(page)).toBe(LauncherItem.NewTerminal)
  await expect(launcher).toBeVisible()

  await page.keyboard.press('Alt+Shift+C')
  await expect(launcher).toBeHidden()
  await expect(panel).toBeVisible()
  await command(page, 'echo console', 'console')
  await page.keyboard.press('Escape')
  await expect(panel).toBeHidden()

  await page.locator('.wos-top-launcher').click()
  await expect(launcher).toBeVisible()
  await page.keyboard.press('Alt+Shift+Enter')
  await expect(launcher).toBeHidden()
  await expect.poll(async () => (await snapshot(desktop)).windowIds.length).toBe(2)
  const second = (await snapshot(desktop)).windowIds[1]!
  await expect.poll(async () => (await snapshot(desktop)).focusedId).toBe(second)
  await expect.poll(() => screen(page), { timeout: 60_000 }).toMatch(/~ \$$/)
  await command(page, 'echo second', 'second')
})

test('power off from the launcher halts into one banner beside the console', async ({ page }) => {
  await openDesktop(page)
  await page.locator('.wos-top-launcher').click()
  await expect(page.locator('.wos-launcher')).toBeVisible()
  await launcherItem(page, LauncherItem.PowerOff).click()
  await halted(page)
  await expect(page.locator('.wos-win')).toHaveCount(0)
  await expectSoleBanner(page, 'halted')

  await expect(confirmBar(page, 'halted')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(windowFrame(page, FIRST_TERMINAL)).toBeVisible({ timeout: 60_000 })
  await ready(page)
})

test('reboot from the launcher shows the console on the stage, then reopens Terminal 1', async ({
  page,
}) => {
  const desktop = await openDesktop(page)
  const placements = await page.evaluateHandle(() => {
    const el = document.querySelector<HTMLElement>('#console')!
    const seen: string[] = []
    const observer = new MutationObserver(() => seen.push(el.dataset.placement ?? ''))
    observer.observe(el, { attributes: true, attributeFilter: ['data-placement'] })
    return seen
  })
  await page.locator('.wos-top-launcher').click()
  await launcherItem(page, LauncherItem.Reboot).click()
  await expect
    .poll(() => placements.evaluate((seen) => seen.filter((p, i) => p !== seen[i - 1]).join(',')), {
      timeout: 60_000,
    })
    .toBe('stage,panel')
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
  // A console granted before the first window may still hold focus.
  if ((await snapshot(desktop)).consoleOpen)
    await other.getByRole('button', { name: 'Console', exact: true }).click()
  await expect.poll(() => snapshot(desktop)).toMatchObject({ consoleInFront: false })
  await mirrorReady(other)
  await expect.poll(() => screen(other)).toContain(`shell=${shell}\n~ $`)
  await command(other, 'echo copy=$$', `copy=${shell}`)
  await expect.poll(() => screen(page)).toContain(`copy=${shell}\n~ $`)

  const toolbar = other.getByRole('toolbar', { name: 'Desktop' })
  await expect(toolbar.getByRole('button', { name: '+ Term' })).toBeDisabled()
  await toolbar.getByRole('button', { name: 'Waffle OS' }).click()
  for (const name of ['New terminal', 'Reboot', 'Power off'])
    await expect(other.getByRole('menuitem', { name, exact: true })).toBeDisabled()
  await other.keyboard.press('Escape')
  await other.keyboard.press('Alt+Shift+Enter')
  expect(await desktop.evaluate((d) => d.openNewTerminal())).toBeNull()
  await frames.getByRole('button', { name: 'Close window' }).click()
  await expect(frames).toHaveCount(0)
  await command(page, 'echo survivor=$$', `survivor=${shell}`)
  await expect.poll(() => snapshot(desktop)).toMatchObject({ consoleInFront: true })
  await mirrorReady(other)
  await command(other, 'target=panel; echo $target', 'panel')
  const next = await openTerminalWindow(page, leader)
  await expect(frames).toHaveCount(1)
  await expect(frames.locator('.wos-win-title')).toHaveText(
    await windowFrame(page, next).locator('.wos-win-title').innerText(),
  )
  expect((await snapshot(desktop)).consoleInFront).toBe(true)
  await command(other, 'echo still-$target', 'still-panel')
  await windowFrame(page, next).getByRole('button', { name: 'Close window' }).click()
  await expect(frames).toHaveCount(0)
  await mirrorReady(other)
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
