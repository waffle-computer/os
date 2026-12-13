import { expect } from '@playwright/test'
import { current, test } from './workspace'
import { command, screen, start, submit } from './console'

test('Ghostty edits the prompt and runs a program on a PTY', async ({ page }) => {
  await start(page)
  await page.getByRole('button', { name: 'Reset home' }).click()
  await page.getByRole('button', { name: 'Cancel' }).click()
  await command(page, 'pwd', '/home/user')
  await submit(page, 'touch note')
  await expect.poll(() => screen(page)).toContain('~ $ touch note\n~ $')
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
  await expect.poll(() => screen(page)).toContain('~ $')
  await command(page, 'cat copy', 'alpha\nbeta')
})

test('bare xargs reads words and prints one joined line after EOF', async ({ page }) => {
  await start(page)
  await submit(page, 'xargs')
  const owner = await current(page)
  await expect.poll(() => owner.evaluate((s) => s.attached)).toBe(true)
  await submit(page, 'maple    syrup')
  await expect.poll(() => screen(page)).toContain('maple    syrup')
  await page.keyboard.press('Control+d')
  await expect.poll(() => screen(page)).toContain('maple syrup\n~ $')
})

test('interrupt, idle keys, history and prompt reset use the real editor', async ({ page }) => {
  await start(page)
  for (const key of ['F1', 'F12', 'PageDown', 'Control+z']) await page.keyboard.press(key)
  await page.keyboard.type('touch abandoned')
  await page.keyboard.press('Control+c')
  await expect.poll(() => screen(page)).toContain('^C\n~ $')
  await command(page, 'pwd', '/home/user')
  await page.keyboard.press('ArrowUp')
  await expect.poll(() => screen(page)).toMatch(/~ \$ pwd$/)
  await page.keyboard.press('Control+c')
  await submit(page, 'reset')
  await page.getByRole('button', { name: 'Delete home' }).click()
  await expect(page.getByRole('status')).toContainText('Home reset.')
  await expect.poll(() => screen(page)).toMatch(/or help\n~ \$$/)
  await page.keyboard.press('ArrowUp')
  await command(page, 'echo fresh', 'fresh')
  await page.keyboard.press('Control+d')
  await expect(page.getByRole('button', { name: 'Reopen' })).toBeVisible()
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

test('without WebGPU the fallback paints the terminal and accepts commands', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'gpu', { value: undefined }))
  await start(page)
  await expect(page.getByRole('group', { name: 'Terminal keys' })).toBeHidden()
  await command(page, 'pwd', '/home/user')
  const terminal = page.locator('#terminal')
  await expect(terminal).toBeVisible()
  // Check the rendered greeting and output, independently of Ghostty's VT buffer.
  await expect
    .poll(async () => {
      const image = await terminal.screenshot()
      return page.evaluate(countBrightPixels, image.toString('base64'))
    })
    .toBeGreaterThan(500)
})

test('Reopen clears a failed terminal launch notice', async ({ page }) => {
  await page.route('**/ghostty-vt-*.wasm', (route) => route.fulfill({ status: 503 }), { times: 1 })
  await page.goto('/')
  await expect(page.locator('#notice')).not.toBeEmpty()
  await page.getByRole('button', { name: 'Reopen' }).click()
  await expect.poll(() => screen(page)).toMatch(/~ \$$/)
  await expect(page.locator('#notice')).toBeEmpty()
})
