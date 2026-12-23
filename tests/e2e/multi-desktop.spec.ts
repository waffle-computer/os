import { expect, type CDPSession, type Page } from '@playwright/test'
import { LayoutMode, ShellMode, type LayoutModeValue } from '../../src/wm'
import { command, rendered, submit } from './console'
import { FIRST_TERMINAL, rectOf, windowFrame } from './desktop'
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
const emptyAction = (page: Page) => page.locator('.wos-desktop-hint button')
const chooser = (page: Page) => page.getByRole('combobox', { name: 'Move to…' })
const mounts = (page: Page) => page.locator('.wos-terminal-mount[data-terminal-id]')
const layout = (page: Page, mode: LayoutModeValue) =>
  page.locator(`.wos-top-layout[data-layout="${mode}"]`)

async function requestDesktop(main: Page) {
  await main.getByRole('button', { name: 'Waffle OS', exact: true }).click()
  await main.getByRole('menuitem', { name: 'Open desktop' }).click()
}

async function secondDesktop(main: Page, request = () => requestDesktop(main)) {
  // Observe requests passively. Routing the opener can stall the popup's CSS in Chromium.
  const [second] = await Promise.all([main.waitForEvent('popup'), request()])
  await expect(second.getByRole('toolbar', { name: 'Desktop' })).toBeVisible()
  await expect(chooser(main)).toBeEnabled()
  await expect(mounts(second)).toHaveCount(0)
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
  const prompt = /\n PID(\d+)\n~ \$$/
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
  const ending = `~ $ ${line}\n${output}\n~ $`
  await expect.poll(() => screen(main)).toContain(ending)
  expect((await screen(main)).split('\n').filter((row) => row.startsWith('live-'))).toEqual(
    Array.from({ length: count }, (_, i) => `live-${pid}-${i + 1}`),
  )
}

test('Move to… keeps one running Bash before either desktop has pointer coordinates', async ({
  page,
}) => {
  const pid = await startShell(page)
  const session = await current(page)
  const boots: string[] = []
  page.context().on('request', (request) => {
    if (SESSION_MODULE.test(request.url())) boots.push(request.url())
  })
  const second = await secondDesktop(page)
  await chooser(page).selectOption({ label: Desktop.Second })
  await expectTerminal(second, page)
  // A key delivered to the empty source must not prefix the next Bash command.
  await page.bringToFront()
  await page.keyboard.type('stray')
  await second.bringToFront()
  await checkInput(page, second, pid, 1)

  await layout(second, LayoutMode.Tiling).click()
  await expect(layout(second, LayoutMode.Tiling)).toHaveAttribute('aria-pressed', 'true')
  await expect(layout(page, LayoutMode.Floating)).toHaveAttribute('aria-pressed', 'true')
  await layout(page, LayoutMode.Scrolling).click()
  await expect(layout(page, LayoutMode.Scrolling)).toHaveAttribute('aria-pressed', 'true')
  await expect(layout(second, LayoutMode.Tiling)).toHaveAttribute('aria-pressed', 'true')

  await chooser(second).selectOption({ label: Desktop.Main })
  await expectTerminal(page, second)
  await checkInput(page, page, pid, 2)
  await chooser(page).selectOption({ label: Desktop.Second })
  await expectTerminal(second, page)
  await checkInput(page, second, pid, 3)
  expect(boots).toEqual([])
  expect(second.workers()).toHaveLength(0)
  await expect(second.locator('script')).toHaveCount(0)
  await second.close()
  await expectTerminal(page)
  await expect(chooser(page)).toBeHidden()
  await checkInput(page, page, pid, 4)
  expect(await session.evaluate((original, live) => original === live, await current(page))).toBe(
    true,
  )
})

async function openLauncher(page: Page) {
  await page.bringToFront()
  await page.getByRole('button', { name: 'Waffle OS', exact: true }).click()
  const launcher = page.locator('.wos-launcher')
  await expect(launcher).toBeVisible()
  return launcher
}

/** Terminal 1 is on the second desktop and focused there, under the launcher of the main one. */
async function launcherOverSecond(page: Page, setUp?: (second: Page) => Promise<void>) {
  const pid = await startShell(page)
  const second = await secondDesktop(page)
  await chooser(page).selectOption({ label: Desktop.Second })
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
      await expect.poll(() => screen(page)).toMatch(/\nrow 200\n~ \$$/)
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
  // The launcher opens while the terminal's early field still has the focus.
  const held = await second.evaluate(async () => {
    document.querySelector<HTMLElement>('.wos-top-new-term')!.click()
    const early = () => document.activeElement?.matches('[data-terminal-id] > textarea.sr-only')
    while (!early()) await new Promise(requestAnimationFrame)
    const main = window.opener as Window
    main.document.querySelector<HTMLElement>('.wos-top-launcher')!.click()
    return early()
  })
  expect(held).toBe(true)
  const launcher = page.locator('.wos-launcher')
  await expect(launcher).toBeVisible()
  await expect(mounts(second).locator('canvas').first()).toBeVisible()
  await expect(mounts(second).locator('> textarea.sr-only')).toHaveCount(0)
  await rendered(second)
  await expect(launcher).toBeVisible()

  await mounts(second).click()
  await expect(launcher).toBeHidden()
  await submit(second, 'echo under-$((40 + 2))')
  await expect.poll(() => screen(page)).toContain('\nunder-42\n~ $')
})

test('Tab into a terminal of the second desktop gives it the keyboard over the launcher', async ({
  page,
}) => {
  await startShell(page)
  const second = await secondDesktop(page)
  await second.bringToFront()
  const create = second.locator('.wos-top-new-term')
  for (const count of [1, 2]) {
    await create.click()
    await expect(mounts(second).locator('canvas')).toHaveCount(count)
  }
  await expect(mounts(second).locator('> textarea.sr-only')).toHaveCount(0)
  await rendered(second)

  const launcher = await openLauncher(page)
  await second.bringToFront()
  await create.focus()
  await expect(launcher).toBeVisible()
  const inTerminal = () =>
    second.evaluate(() => Boolean(document.activeElement?.closest('[data-terminal-id]')))
  for (let i = 0; i < 20 && !(await inTerminal()); i++) await second.keyboard.press('Tab')
  expect(await inTerminal()).toBe(true)
  await expect(launcher).toBeHidden()

  await submit(second, 'echo tabbed-$((40 + 2))')
  await expect.poll(() => screen(page)).toContain('\ntabbed-42\n~ $')
  await second.keyboard.press('Alt+Shift+H')
  await expect.poll(() => screen(page)).not.toContain('tabbed')
  await submit(second, 'echo stepped-$((40 + 2))')
  await expect.poll(() => screen(page)).toContain('\nstepped-42\n~ $')
})

async function followShell(page: Page) {
  const pid = await startShell(page)
  const main = await follower(page, shellUrl('/', ShellMode.Desktop))
  await expect(windowFrame(main, FIRST_TERMINAL)).toBeVisible()
  const toggle = main.getByRole('button', { name: 'Console', exact: true })
  if ((await toggle.getAttribute('aria-pressed')) === 'true') await toggle.click()
  await mirrorReady(main)
  await expect.poll(() => screen(main)).toContain(`PID${pid}\n~ $`)
  const session = await current(main)
  const grant = await session.evaluateHandle((s) => {
    const offer = s.mirrors!.extras[0]!
    return () => s.mirrors?.extras.includes(offer) ?? false
  })
  await main.setViewportSize({ width: 960, height: 1160 })
  const second = await secondDesktop(main)
  await second.setViewportSize({ width: 1760, height: 720 })
  await rendered(second)
  await expect(second.getByRole('button', { name: '+ Term' })).toBeDisabled()
  await expect(emptyAction(second)).toBeDisabled()
  return { pid, main, second, currentGrant: () => grant.evaluate((live) => live()) }
}

test('a follower moves the same grant to a second desktop and recovers it on close', async ({
  page,
}) => {
  test.setTimeout(180_000)
  const { pid, main, second, currentGrant } = await followShell(page)
  await chooser(main).selectOption({ label: Desktop.Second })
  await expectTerminal(second, main)
  await expect(emptyAction(main)).toBeDisabled()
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
  await windowFrame(second, FIRST_TERMINAL).getByRole('button', { name: 'Close window' }).click()
  await expect(mounts(second)).toHaveCount(0)
  await expect(main.locator('#console')).toBeVisible()
  await mirrorReady(main)
  expect(await currentGrant()).toBe(false)
  await second.bringToFront()
  await submit(second, 'echo stale >>~/stray')
  await second.close()
  await expect(mounts(main)).toHaveCount(0)
  await command(main, 'test ! -e ~/stray && echo panel', 'panel')
  await checkInput(page, page, pid, 2)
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
  await expect(chooser(page)).toBeHidden()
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
