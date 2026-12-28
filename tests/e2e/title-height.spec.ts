import { expect, type Page } from '@playwright/test'
import { ShellMode } from '../../src/shell-mode'
import { command, rendered } from './console'
import { FIRST_TERMINAL, openDesktop, openTerminalWindow, rectOf, windowFrame } from './desktop'
import { navigate } from './navigation'
import { withTabZoom, zoomTab } from './tab-zoom'
import { titleHeights } from './title-height'
import { ready, shellUrl, test } from './workspace'

test('a rejected title height leaves a clean page for a valid retry', async ({ page }) => {
  await titleHeights(page, 0, 44)
  await navigate(page, shellUrl('/', ShellMode.Desktop))
  await expect(page.locator('#panic')).toContainText('titleBarHeightPx')
  const untouched = await page.locator('main').evaluate((main) => ({
    shell: main.dataset.shell,
    inputs: main.querySelectorAll('#terminal > *').length,
    controls: main.querySelectorAll('#keys button').length,
  }))
  expect(untouched).toEqual({ shell: undefined, inputs: 0, controls: 0 })
  await page.keyboard.press('Enter')
  await ready(page)
  await expect(page.locator('#keys[data-wos-touch]')).toHaveCount(1)
  await expect(page.locator('#keys button')).toHaveCount(0)
  await expect(page.locator('#terminal > .wos-system-log')).toHaveCount(1)
  const frame = windowFrame(page, FIRST_TERMINAL)
  await expect(frame.locator('.wos-win-bar')).toHaveCSS('height', '44px')
  await expect(frame.locator('textarea')).toBeFocused()
  await command(page, 'echo retry', 'retry')
})

async function terminalOrigin(page: Page, zoom = 1) {
  await titleHeights(page, 1)
  const desktop = await openDesktop(page)
  if (zoom !== 1) await zoomTab(page, zoom)
  const second = await openTerminalWindow(page, desktop)
  const frame = windowFrame(page, second)
  await rectOf(page, second)
  const position = async () => {
    await rendered(page)
    return frame.evaluate((el) => {
      const bar = el.querySelector('.wos-win-bar')!.getBoundingClientRect()
      const mount = el.querySelector('.wos-terminal-mount')!.getBoundingClientRect()
      const canvas = el.querySelector('canvas')!
      return {
        title: bar.height,
        offset: mount.y - el.getBoundingClientRect().y,
        width: canvas.width,
        height: canvas.height,
      }
    })
  }
  const first = await position()
  expect(first.title).toBeCloseTo(1)
  expect(first.offset).toBeCloseTo(1)
  await windowFrame(page, FIRST_TERMINAL).locator('textarea').focus()
  await expect(frame).not.toHaveClass(/is-focused/)
  expect(await position()).toEqual(first)
  await frame.locator('textarea').focus()
  await expect(frame).toHaveClass(/is-focused/)
  expect(await position()).toEqual(first)
}

test('a one-pixel terminal title keeps its mount still across focus changes', async ({ page }) => {
  await terminalOrigin(page)
})

for (const zoom of [0.75, 1.25]) {
  test(`a one-pixel terminal title keeps its mount at ${zoom * 100}% tab zoom`, async ({
    browserName,
    playwright,
    baseURL,
  }) => {
    test.skip(browserName !== 'chromium', 'Tab zoom uses the Chromium extension API')
    await withTabZoom(playwright.chromium, baseURL!, (page) => terminalOrigin(page, zoom))
  })
}
