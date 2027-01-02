import { expect, type Locator, type Page } from '@playwright/test'
import { ShellMode } from '../../src/shell-mode'
import { FIRST_TERMINAL, openDesktop, windowFrame } from './desktop'
import { TERMINAL_WASM } from './early'
import { navigate } from './navigation'
import { current, halted, ready, reset, shellUrl, test } from './workspace'
import { command, launched, paste, screen, start, submit } from './console'

test('Ghostty drives real bash on a PTY', async ({ page }) => {
  await start(page)
  await reset(page, false)
  await command(page, 'pwd', '/home/user')
  await command(page, 'touch note')
  await command(page, 'ls', 'note')
  await command(page, 'find . -name note', './note')
  const owner = await current(page)
  expect(await owner.evaluate((s) => s.runtime.filesystem.readText('/home/user/note'))).toBe('')
})

test('search, edit, filter and archive Python files through the terminal', async ({ page }) => {
  test.setTimeout(240_000)
  await start(page)
  await command(
    page,
    String.raw`python3 -c 'open("data","w").write("alpha\nbeta\n");open("json","w").write("{\"n\":42}")'`,
  )
  await command(page, 'rg --color never alpha data', '1:alpha')
  await command(page, 'grep beta data', 'beta')
  await command(page, 'sed s/beta/gamma/ data', 'alpha\ngamma')
  await command(page, 'jq -M .n json', '42')
  await command(page, 'tar -cf archive.tar data')
  await command(page, 'mv data copy')
  await command(page, 'tar -xf archive.tar')
  await command(page, 'diff data copy')
  const owner = await current(page)
  expect(await owner.evaluate((s) => s.runtime.filesystem.readText('/home/user/data'))).toBe(
    'alpha\nbeta\n',
  )
  await page.reload()
  await ready(page)
  await command(page, 'cat copy', 'alpha\nbeta')
})

// Enter and the next byte reach the PTY in one write, so the byte waits in the input queue while
// readline still has echo off. As on Linux, it is never echoed, and xargs still reads it first.
test('bare xargs reads a typed-ahead byte, then joins words after EOF', async ({ page }) => {
  await start(page)
  await command(page, "bind 'set enable-bracketed-paste off'")
  await paste(page, 'xargs\nm')
  await launched(page, 'xargs')
  await submit(page, 'aple    syrup')
  await expect.poll(() => screen(page)).toMatch(/~ \$ xargs\naple {4}syrup$/)
  await page.keyboard.press('Control+d')
  await expect.poll(() => screen(page)).toMatch(/~ \$ xargs\naple {4}syrup\nmaple syrup\n~ \$$/)
})

test('interrupt, history and home reset work cleanly with real bash readline', async ({ page }) => {
  await start(page)
  await page.keyboard.type('touch abandoned')
  await expect.poll(() => screen(page)).toMatch(/~ \$ touch abandoned$/)
  await page.keyboard.press('Control+c')
  await expect.poll(() => screen(page)).toMatch(/\^C\n~ \$$/)
  await command(page, 'pwd', '/home/user')
  await page.keyboard.press('ArrowUp')
  await expect.poll(() => screen(page)).toMatch(/~ \$ pwd$/)
  await page.keyboard.press('Control+c')
  await expect.poll(() => screen(page)).toMatch(/~ \$$/)
  await reset(page)
  await expect(page.getByRole('status')).toContainText('Home reset.')
  await ready(page)
  await command(page, 'echo fresh', 'fresh')
  await page.keyboard.press('Control+d')
  await halted(page)
})

async function countBrightPixels(data: string) {
  const img = new Image()
  img.src = 'data:image/png;base64,' + data
  await img.decode()
  const canvas = document.createElement('canvas')
  canvas.width = img.width
  canvas.height = img.height
  const ctx = canvas.getContext('2d')!
  ctx.drawImage(img, 0, 0)
  const pixels = ctx.getImageData(0, 0, img.width, img.height).data
  let bright = 0
  for (let i = 0; i < pixels.length; i += 4) if (pixels[i]! > 128) bright++
  return bright
}

async function expectPaintedTerminal(page: Page, terminal: Locator) {
  await expect(page.getByRole('group', { name: 'Terminal keys' })).toBeHidden()
  await command(page, 'pwd', '/home/user')
  await expect(terminal).toBeVisible()
  // Check the rendered greeting and output, independently of Ghostty's VT buffer.
  await expect
    .poll(async () => {
      const image = await terminal.screenshot()
      return page.evaluate(countBrightPixels, image.toString('base64'))
    })
    .toBeGreaterThan(500)
}

test('Console paints the terminal and accepts commands without WebGPU', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'gpu', { value: undefined }))
  await start(page)
  await expectPaintedTerminal(page, page.locator('#terminal'))
})

test('without WebGPU the fallback paints the terminal and accepts commands', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'gpu', { value: undefined }))
  await openDesktop(page)
  const terminal = windowFrame(page, FIRST_TERMINAL).locator('.wos-terminal-mount')
  await expectPaintedTerminal(page, terminal)
})

test('Enter retries a terminal panic and clears the fallback', async ({ page }) => {
  await page.route(TERMINAL_WASM, (route) => route.fulfill({ status: 503 }))
  await navigate(page, shellUrl('/', ShellMode.Console))
  await expect(page.locator('#panic')).toContainText('Kernel panic')
  await expect(page.locator('#panic')).toBeVisible()
  await page.unroute(TERMINAL_WASM)
  await page.keyboard.press('Enter')
  await expect.poll(() => screen(page), { timeout: 60_000 }).toMatch(/~ \$$/)
  await expect(page.locator('main')).toHaveAttribute('data-shell', ShellMode.Console)
  await expect(page.locator('#panic')).toBeHidden()
})
