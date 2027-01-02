import { expect, type CDPSession, type Page } from '@playwright/test'
import { ShellMode } from '../../src/shell-mode'
import { LayoutMode } from '../../src/wm'
import { command, rendered, submit } from './console'
import { FIRST_TERMINAL, rectOf, windowFrame } from './desktop'
import { task as taskButton } from './desktop-controls'
import { expectNoDrag, take } from './drag'
import { cross, preview } from './desktop-crossing'
import {
  current,
  follower,
  mirrorReady,
  open,
  screen,
  SESSION_MODULE,
  shellUrl,
  test,
} from './workspace'

const Desktop = { Main: 'Main desktop', Second: 'Desktop 2' } as const
const launcherButton = (page: Page) =>
  page.getByRole('button', { name: 'Waffle OS menu', exact: true })
const launcherMenu = (page: Page) => page.getByRole('menu', { name: 'Waffle OS menu' })
const item = (page: Page, name: string) =>
  launcherMenu(page).getByRole('menuitem', { name, exact: true })
const moveItem = (page: Page, to: string) => item(page, 'Move terminal to ' + to)
const mounts = (page: Page) => page.locator('.wos-terminal-mount[data-terminal-id]')
const layer = (page: Page) => page.locator('.wos-wm')

async function openLauncher(page: Page) {
  await page.bringToFront()
  await launcherButton(page).click()
  const launcher = launcherMenu(page)
  await expect(launcher).toBeVisible()
  await expect(item(page, 'Command bar')).toBeFocused()
  return launcher
}

async function requestDesktop(main: Page) {
  await openLauncher(main)
  await item(main, 'Open desktop').click()
}

async function move(page: Page, to: string) {
  await openLauncher(page)
  await moveItem(page, to).click()
  await expect(launcherMenu(page)).toBeHidden()
}

async function noSecondary(page: Page) {
  const menu = await openLauncher(page)
  await expect(moveItem(page, Desktop.Second)).toHaveCount(0)
  await expect(item(page, 'Show ' + Desktop.Second)).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(menu).toBeHidden()
}

async function noLaunch(page: Page, desktop: (typeof Desktop)[keyof typeof Desktop]) {
  const taskbar = page.getByRole('navigation', { name: 'Taskbar' })
  await expect(taskbar).toBeVisible()
  await expect(taskbar.getByRole('button', { name: 'Terminal', exact: true })).toHaveCount(0)
  await openLauncher(page)
  await expect(item(page, 'New terminal')).toHaveCount(0)
  await item(page, 'Command bar').click()
  const search = page.getByRole('combobox', { name: 'Search commands' })
  await expect(search).toBeFocused()
  await expect(page.getByRole('option', { name: /^New terminal$/i })).toHaveCount(0)
  const terminal = page.getByRole('option', { name: /^Terminal$/i })
  // Only the primary desktop offers the Terminal preferences.
  if (desktop === Desktop.Main) await expect(terminal).toHaveAccessibleDescription('Settings')
  else await expect(terminal).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(search).toBeHidden()
}

async function secondDesktop(main: Page, request = () => requestDesktop(main)) {
  // Observe requests passively. Routing the opener can stall the popup's CSS in Chromium.
  const [second] = await Promise.all([main.waitForEvent('popup'), request()])
  await expect(launcherButton(second)).toBeVisible()
  await expect(layer(second)).toHaveCount(1)
  await expect(second.locator('.wos-top-bar, .wos-launcher, .wos-top-layout')).toHaveCount(0)
  await expect(mounts(second)).toHaveCount(0)
  await openLauncher(main)
  await expect(moveItem(main, Desktop.Second)).toBeEnabled()
  await item(main, 'Show ' + Desktop.Second).click()
  await expect(launcherMenu(main)).toBeHidden()
  return second
}

// Inspect the composed picture before sending a key that could repair a blank first frame.
async function hasMagenta(png: string) {
  const img = new Image()
  img.src = 'data:image/png;base64,' + png
  await img.decode()
  const ctx = new OffscreenCanvas(img.width, img.height).getContext('2d')!
  ctx.drawImage(img, 0, 0)
  const { data } = ctx.getImageData(0, 0, img.width, img.height)
  let pixels = 0
  for (let i = 0; i < data.length; i += 4) {
    if (data[i]! > 220 && data[i + 1]! < 40 && data[i + 2]! > 220) pixels++
  }
  return pixels > 100
}

async function expectTerminal(owner: Page, empty?: Page, capture?: CDPSession) {
  if (empty) await expect(mounts(empty)).toHaveCount(0)
  await expect(mounts(owner)).toHaveCount(1)
  await expect(mounts(owner)).toHaveAttribute('data-terminal-id', FIRST_TERMINAL)
  await expect(mounts(owner)).toHaveCSS('visibility', 'visible')
  await owner.bringToFront()
  await expect(mounts(owner)).toHaveCSS('opacity', '1')
  await expect
    .poll(() => mounts(owner).evaluate((el) => el.contains(document.activeElement)))
    .toBe(true)
  await expect
    .poll(async () => {
      // A locator screenshot scrolls a clipped floating window and changes the next pickup.
      const clip = await mounts(owner).boundingBox()
      if (!clip) return false
      // Playwright's screenshot viewport restore would revert an emulated secondary DPR.
      const png = capture
        ? (await capture.send('Page.captureScreenshot', { format: 'png' })).data
        : (await owner.screenshot({ clip })).toString('base64')
      return owner.evaluate(hasMagenta, png)
    })
    .toBe(true)
}

async function startShell(main: Page) {
  await open(main, '/', ShellMode.Desktop)
  await submit(main, String.raw`mark=live; n=0; printf '\033[48;2;255;0;255m PID%s \033[0m\n' $$`)
  const prompt = /\n PID(\d+)\n\n~ ❯$/
  await expect.poll(() => screen(main)).toMatch(prompt)
  const pid = prompt.exec(await screen(main))![1]!
  await expectTerminal(main)
  return pid
}

// The opener exposes the selected terminal's readable lines. Only the owning page types.
async function checkInput(main: Page, owner: Page, pid: string, count: number) {
  const line = 'echo $mark-$$-$((++n))'
  await submit(owner, line)
  const output = `live-${pid}-${count}`
  const ending = `~ ❯ ${line}\n${output}\n\n~ ❯`
  await expect.poll(() => screen(main)).toContain(ending)
  expect((await screen(main)).split('\n').filter((row) => row.startsWith('live-'))).toEqual(
    Array.from({ length: count }, (_, i) => `live-${pid}-${i + 1}`),
  )
}

test('Main can leave full screen while a secondary terminal has focus', async ({ page }) => {
  const pid = await startShell(page)
  const second = await secondDesktop(page)
  await page.bringToFront()
  await page.keyboard.press('Alt+Shift+F')
  const exit = page.getByRole('button', { name: 'Exit full screen' })
  await expect(exit).toBeVisible()
  await openLauncher(second)
  await item(second, 'New terminal').click()
  await expect(windowFrame(second, 'terminal-2')).toHaveClass(/is-focused/)
  await expect(mounts(second).locator('.ghostty-webgpu-input')).toBeFocused()
  await expect(second.getByRole('button', { name: 'Exit full screen' })).toHaveCount(0)
  await expect(exit).toBeVisible()
  await exit.click()
  await expect(exit).toHaveCount(0)
  await expect(windowFrame(page, FIRST_TERMINAL)).toHaveClass(/is-focused/)
  await checkInput(page, page, pid, 1)
  await second.close()
})

async function chooseTerminalTask(owner: Page, action: string) {
  await owner.bringToFront()
  await taskButton(owner, 'Terminal').click({ button: 'right' })
  const menu = owner.getByRole('menu', { name: 'Terminal', exact: true })
  await expect(menu.getByRole('menuitem', { name: action, exact: true })).toBeFocused()
  await owner.keyboard.press('Enter')
  await expect(menu).toHaveCount(0)
}

test('a taskbar right click offers terminal actions for its own desktop', async ({ page }) => {
  await startShell(page)
  const second = await secondDesktop(page)
  try {
    await chooseTerminalTask(page, 'Focus window')
    await expect(taskButton(page, 'Terminal')).toHaveAttribute('aria-current', 'true')
    await chooseTerminalTask(second, 'New terminal')
    await expect(mounts(second)).toHaveAttribute('data-terminal-id', 'terminal-2')
    await expect(mounts(page)).toHaveAttribute('data-terminal-id', FIRST_TERMINAL)
  } finally {
    await second.close()
  }
})

test('a secondary wallpaper menu dismisses on a blank press and on Escape after blur', async ({
  page,
}) => {
  await startShell(page)
  const second = await secondDesktop(page)
  await second.bringToFront()
  const stage = second.locator('#desktop-stage')
  const show = () => stage.click({ button: 'right', position: { x: 12, y: 12 } })
  const menu = second.getByRole('menu', { name: 'Desktop', exact: true })
  await show()
  await expect(menu).toBeVisible()
  const { width, height } = (await stage.boundingBox())!
  await stage.click({ position: { x: width - 12, y: height - 12 } })
  await expect(menu).toBeHidden()
  await show()
  await expect(menu.getByRole('menuitem').first()).toBeFocused()
  await menu.getByRole('menuitem').first().blur()
  expect(await second.evaluate(() => document.activeElement === document.body)).toBe(true)
  await second.keyboard.press('Escape')
  await expect(menu).toBeHidden()
  await second.close()
})

test('only user activation opens a desktop, and the host lock covers its terminal', async ({
  page,
}) => {
  const pid = await startShell(page)
  const before = page.context().pages().length
  const menu = await openLauncher(page)
  await item(page, 'Open desktop').dispatchEvent('click')
  await expect(menu).toBeHidden()
  expect(page.context().pages()).toHaveLength(before)

  const second = await secondDesktop(page)
  await move(page, Desktop.Second)
  await expectTerminal(second, page)
  await openLauncher(second)
  await expect(item(second, 'Open desktop')).toHaveCount(0)
  await item(second, 'Command bar').click()
  const search = second.getByRole('combobox', { name: 'Search commands' })
  await expect(search).toBeFocused()
  await second.keyboard.press('Escape')
  await expect(search).toBeHidden()
  await expectTerminal(second)

  await openLauncher(page)
  await item(page, 'Lock screen').click()
  const lock = page.getByRole('dialog', { name: 'Locked' })
  await expect(lock).toBeVisible()
  await expect(second.locator('main')).toHaveJSProperty('inert', true)
  await expect(mounts(second)).toBeHidden()
  await second.bringToFront()
  await second.keyboard.press('Alt+Shift+Enter')
  await second.keyboard.type('stray')
  await page.bringToFront()
  await lock.locator('.lock-clock').click()
  await lock.getByRole('button', { name: 'Unlock' }).click()
  await expect(second.locator('main')).toHaveJSProperty('inert', false)
  await expectTerminal(second, page)
  await checkInput(page, second, pid, 1)
  await second.close()
  await expectTerminal(page)
})

test('Moving a terminal keeps one running Bash before either desktop has pointer coordinates', async ({
  page,
}) => {
  const pid = await startShell(page)
  const session = await current(page)
  const boots: string[] = []
  page.context().on('request', (request) => {
    if (SESSION_MODULE.test(request.url())) boots.push(request.url())
  })
  const second = await secondDesktop(page)
  await move(page, Desktop.Second)
  await expectTerminal(second, page)
  // A key delivered to the empty source must not prefix the next Bash command.
  await page.bringToFront()
  await page.keyboard.type('stray')
  await second.bringToFront()
  await checkInput(page, second, pid, 1)

  await second.keyboard.press('Alt+Shift+Space')
  await second.keyboard.press('Alt+Shift+Space')
  await expect(layer(second)).toHaveAttribute('data-wm-mode', LayoutMode.Tiling)
  await expect(layer(page)).toHaveAttribute('data-wm-mode', LayoutMode.Floating)
  await page.bringToFront()
  await page.keyboard.press('Alt+Shift+Space')
  await expect(layer(page)).toHaveAttribute('data-wm-mode', LayoutMode.Scrolling)
  await expect(layer(second)).toHaveAttribute('data-wm-mode', LayoutMode.Tiling)

  await move(second, Desktop.Main)
  await expectTerminal(page, second)
  await checkInput(page, page, pid, 2)
  await move(page, Desktop.Second)
  await expectTerminal(second, page)
  await checkInput(page, second, pid, 3)
  expect(boots).toEqual([])
  expect(second.workers()).toHaveLength(0)
  await expect(second.locator('script')).toHaveCount(0)
  await second.close()
  await expectTerminal(page)
  // No WM command between recovery and the first click. The task must already own the new mount.
  const task = page
    .getByRole('navigation', { name: 'Taskbar' })
    .getByRole('button', { name: 'Terminal', exact: true })
  await task.click()
  await expect(windowFrame(page, FIRST_TERMINAL)).toBeHidden()
  await task.click()
  await expectTerminal(page)
  await noSecondary(page)
  await checkInput(page, page, pid, 4)
  expect(await session.evaluate((original, live) => original === live, await current(page))).toBe(
    true,
  )
})

/** Terminal 1 is on the second desktop and focused there, under the launcher of the main one. */
async function launcherOverSecond(page: Page, setUp?: (second: Page) => Promise<void>) {
  const pid = await startShell(page)
  const second = await secondDesktop(page)
  await move(page, Desktop.Second)
  await expectTerminal(second, page)
  await setUp?.(second)
  const launcher = await openLauncher(page)
  await second.bringToFront()
  await expect(launcher).toBeVisible()
  expect(await mounts(second).evaluate((el) => el.contains(document.activeElement))).toBe(true)
  return { pid, second, launcher }
}

test('a click on a terminal of the second desktop closes the launcher of the main one', async ({
  page,
}) => {
  const { pid, second, launcher } = await launcherOverSecond(page)
  await mounts(second).click()
  await expect(launcher).toBeHidden()
  await checkInput(page, second, pid, 1)
})

test.describe('by touch', () => {
  test.use({ hasTouch: true })

  test('a tap on the terminal of the second desktop that has the focus closes the launcher', async ({
    page,
  }) => {
    const { pid, second, launcher } = await launcherOverSecond(page)
    await mounts(second).tap()
    await expect(launcher).toBeHidden()
    await checkInput(page, second, pid, 1)
  })

  test('a tap on the scrollbar of a terminal of the second desktop closes the launcher', async ({
    page,
  }) => {
    const { pid, second, launcher } = await launcherOverSecond(page, async (second) => {
      await submit(second, 'for i in {1..200}; do echo row $i; done')
      await expect.poll(() => screen(page)).toMatch(/\nrow 200\n\n~ ❯$/)
    })
    // At the last row the thumb is at the end of its track. The terminal keeps a tap on it to itself.
    const track = (await mounts(second).getByRole('scrollbar').boundingBox())!
    await second.touchscreen.tap(track.x + track.width / 2, track.y + track.height - 8)
    await expect(launcher).toBeHidden()
    await checkInput(page, second, pid, 1)
  })
})

test('a terminal of the second desktop that opens under the launcher leaves it open', async ({
  page,
}) => {
  await startShell(page)
  const second = await secondDesktop(page)
  await second.bringToFront()
  await openLauncher(second)
  // Trigger both actions in one task before the view can take over from its stand-in.
  const held = await item(second, 'New terminal').evaluate((button: HTMLButtonElement) => {
    button.click()
    const field = document.activeElement
    if (!field?.matches('[data-terminal-id] > textarea.sr-only')) return false
    const main = window.opener as Window
    main.document
      .querySelector<HTMLElement>('[aria-label="Waffle OS menu"][aria-haspopup="menu"]')!
      .click()
    return document.activeElement === field
  })
  expect(held).toBe(true)
  const launcher = launcherMenu(page)
  await expect(launcher).toBeVisible()
  await expect(mounts(second).locator('canvas').first()).toBeVisible()
  await expect(mounts(second).locator('> textarea.sr-only')).toHaveCount(0)
  await rendered(second)
  await expect(launcher).toBeVisible()

  await mounts(second).click()
  await expect(launcher).toBeHidden()
  await submit(second, 'echo under-$((40 + 2))')
  await expect.poll(() => screen(page)).toContain('\nunder-42\n\n~ ❯')
})

test('Tab into a terminal of the second desktop gives it the keyboard over the launcher', async ({
  page,
}) => {
  await startShell(page)
  const second = await secondDesktop(page)
  await second.bringToFront()
  for (const count of [1, 2]) {
    await openLauncher(second)
    await item(second, 'New terminal').click()
    await expect(mounts(second).locator('canvas')).toHaveCount(count)
  }
  await expect(mounts(second).locator('> textarea.sr-only')).toHaveCount(0)
  await rendered(second)

  const launcher = await openLauncher(page)
  await second.bringToFront()
  await launcherButton(second).focus()
  await expect(launcher).toBeVisible()
  const inTerminal = () =>
    second.evaluate(() => Boolean(document.activeElement?.closest('[data-terminal-id]')))
  for (let i = 0; i < 20 && !(await inTerminal()); i++) await second.keyboard.press('Tab')
  expect(await inTerminal()).toBe(true)
  await expect(launcher).toBeHidden()

  await submit(second, 'echo tabbed-$((40 + 2))')
  await expect.poll(() => screen(page)).toContain('\ntabbed-42\n\n~ ❯')
  await second.keyboard.press('Alt+Shift+H')
  await expect.poll(() => screen(page)).not.toContain('tabbed')
  await submit(second, 'echo stepped-$((40 + 2))')
  await expect.poll(() => screen(page)).toContain('\nstepped-42\n\n~ ❯')
})

async function followShell(page: Page) {
  const pid = await startShell(page)
  const main = await follower(page, shellUrl('/', ShellMode.Desktop))
  await expect(windowFrame(main, FIRST_TERMINAL)).toBeVisible()
  await mirrorReady(main)
  await expect.poll(() => screen(main)).toContain(`PID${pid}\n\n~ ❯`)
  const session = await current(main)
  const grant = await session.evaluateHandle((s) => {
    const offer = s.mirrors!.extras[0]!
    return () => s.mirrors?.extras.includes(offer) ?? false
  })
  await main.setViewportSize({ width: 960, height: 1160 })
  const second = await secondDesktop(main)
  await second.setViewportSize({ width: 1760, height: 720 })
  await rendered(second)
  await noLaunch(second, Desktop.Second)
  return { pid, main, second, currentGrant: () => grant.evaluate((live) => live()) }
}

test('a follower moves the same grant to a second desktop and recovers it on close', async ({
  page,
}) => {
  test.setTimeout(180_000)
  const { pid, main, second, currentGrant } = await followShell(page)
  await move(main, Desktop.Second)
  await expectTerminal(second, main)
  await noLaunch(main, Desktop.Main)
  await main.bringToFront()
  await submit(main, 'echo stale >>~/stray')
  await second.bringToFront()
  await second.keyboard.press('Alt+Shift+Enter')
  await checkInput(main, second, pid, 1)
  await expect(mounts(second)).toHaveCount(1)
  expect(await currentGrant()).toBe(true)
  await second.close()
  await expectTerminal(main)
  await mirrorReady(main)
  expect(await currentGrant()).toBe(true)
  await checkInput(main, main, pid, 2)
  await command(page, 'test ! -e ~/stray && echo $mark-$$-$n', `live-${pid}-2`)
})

test('dragging then dismissing a follower window retires only its grant', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'Requires trusted outside release and screen coordinates.')
  test.setTimeout(180_000)
  const { pid, main, second, currentGrant } = await followShell(page)
  await cross(main, second, { x: 1080, y: 150 })
  await expectTerminal(second, main)
  await checkInput(main, second, pid, 1)
  expect(await currentGrant()).toBe(true)
  // A follower keeps its desktops only while it has a grant. Leave a second shell on Main
  // so the empty popup can still receive keys after the dragged copy closes.
  await openLauncher(page)
  await item(page, 'New terminal').click()
  const other = 'terminal-2'
  await expect(windowFrame(main, other)).toBeVisible()
  await second.bringToFront()
  await windowFrame(second, FIRST_TERMINAL).getByRole('button', { name: 'Close window' }).click()
  await expect(mounts(second)).toHaveCount(0)
  await expect.poll(currentGrant).toBe(false)
  await second.bringToFront()
  await submit(second, 'echo stale >>~/stray')
  await main.bringToFront()
  await mounts(main).click()
  await command(main, 'echo kept-$((1 + 1))', 'kept-2')

  // With the last grant gone, the follower tears down the popup itself.
  const closed = second.waitForEvent('close')
  await windowFrame(main, other).getByRole('button', { name: 'Close window' }).click()
  await closed
  await expect(mounts(main)).toHaveCount(0)
  await page.bringToFront()
  await windowFrame(page, other).getByRole('button', { name: 'Close window' }).click()
  await expectTerminal(page)
  await checkInput(page, page, pid, 2)
  await command(page, 'test ! -e ~/stray && echo $mark-$$-$n', `live-${pid}-2`)
})

test('a blocked popup can retry and an uncalibrated outside release leaves Bash in place', async ({
  page,
}) => {
  const pid = await startShell(page)
  await page.evaluate(() => {
    const open = window.open
    window.open = () => {
      window.open = open
      return null
    }
  })
  await requestDesktop(page)
  const retry = page.getByRole('button', { name: 'Retry' })
  await expect(retry).toBeVisible()
  await noSecondary(page)
  const second = await secondDesktop(page, () => retry.click())
  await expect(retry).toBeHidden()
  await page.bringToFront()
  const before = await rectOf(page, FIRST_TERMINAL)
  const from = await take(page, FIRST_TERMINAL)
  const width = page.viewportSize()!.width
  await page.mouse.move(width - 2, from.y)
  await page.mouse.move(width + 75, from.y)
  await page.mouse.up()
  // Firefox may report a buttonless move on re-entry instead of an outside up.
  await page.mouse.move(from.x, from.y)
  await expectNoDrag(page)
  await expect(preview(second)).toHaveCount(0)
  expect(await rectOf(page, FIRST_TERMINAL)).toEqual(before)
  await expectTerminal(page, second)
  await checkInput(page, page, pid, 1)
})

for (const density of [1, 1.5]) {
  test(`a captured title drag previews, cancels and carries Bash both ways at the grip at ${density}x`, async ({
    page,
    browserName,
  }) => {
    test.skip(
      browserName !== 'chromium',
      'Firefox can miss the outside release. WebKit reports flat screen coordinates.',
    )
    await roundTrip(page, density)
  })
}

async function roundTrip(page: Page, density: number) {
  // Each emulated viewport has an exposed strip. Never reposition a browser window.
  await page.setViewportSize({ width: 960, height: 1160 })
  const pid = await startShell(page)
  const second = await secondDesktop(page)
  const viewport = { width: 1760, height: 720 }
  await second.setViewportSize(viewport)
  const capture = density === 1 ? undefined : await second.context().newCDPSession(second)
  await capture?.send('Emulation.setDeviceMetricsOverride', {
    ...viewport,
    deviceScaleFactor: density,
    mobile: false,
  })
  await rendered(second)

  const outward = { x: 1080, y: 150 }
  await cross(page, second, outward, true)
  await expectTerminal(page, second)
  await cross(page, second, outward)
  await expectTerminal(second, page, capture)
  await checkInput(page, second, pid, 1)
  expect(await page.evaluate(() => devicePixelRatio)).toBe(1)
  expect(await second.evaluate(() => devicePixelRatio)).toBe(density)
  await cross(second, page, { x: 210, y: 850 })
  await expectTerminal(page, second)
  await checkInput(page, page, pid, 2)
  await submit(page, 'exit')
  await expect(windowFrame(page, FIRST_TERMINAL)).toHaveCount(0)
  await expect(mounts(second)).toHaveCount(0)
  await capture?.detach()
}
