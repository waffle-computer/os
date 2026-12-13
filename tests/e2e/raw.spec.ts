import { expect } from '@playwright/test'
import { cat, command, paste, screen, start } from './console'
import { raw } from './raw'
import { test } from './workspace'

for (const key of ['q', 'k']) {
  test(`a fresh PTY restores echo and SIGINT after raw ${key === 'q' ? 'exit' : 'SIGKILL'}`, async ({
    page,
  }) => {
    await start(page)
    await raw(page)
    await page.keyboard.press('z')
    await expect.poll(() => screen(page)).toMatch(/122$/)
    await page.keyboard.press(key)
    const end = key === 'q' ? /122\s+~ \$$/ : /raw stopped by signal 9\n~ \$$/
    await expect.poll(() => screen(page)).toMatch(end)
    await cat(page)
    await page.keyboard.type('hello')
    await expect.poll(() => screen(page)).toMatch(/\nhello$/)
    await page.keyboard.press('Enter')
    await expect.poll(() => screen(page)).toMatch(/\nhello\nhello$/)
    await page.keyboard.press('Control+c')
    await expect.poll(() => screen(page)).toContain('cat stopped by signal 2\n~ $')
    await command(page, 'pwd', '/home/user')
  })
}

test('SIGWINCH lets the guest query the fitted grid after rotation', async ({ page }) => {
  await start(page)
  await raw(page)
  const grid = async () => {
    const matches = Array.from((await screen(page)).matchAll(/size (\d+)x(\d+)/g))
    const last = matches.at(-1)
    if (!last) return [NaN, NaN] as const
    return [Number(last[1]), Number(last[2])] as const
  }
  const [width, height] = await grid()
  await page.setViewportSize({ width: 390, height: 844 })
  await expect.poll(async () => (await grid())[0]).toBeLessThan(width)
  const [cols, rows] = await grid()
  expect(rows).toBeGreaterThan(height)
  await page.setViewportSize({ width: 844, height: 390 })
  await expect.poll(async () => (await grid())[0]).toBeGreaterThan(cols)
  expect((await grid())[1]).toBeLessThan(rows)
  await page.keyboard.press('q')
  await expect.poll(() => screen(page)).toMatch(/~ \$$/)
})

test('large paste is delivered intact and overflow rejects the entire block', async ({ page }) => {
  await start(page)
  await raw(page)
  await paste(page, 'p' + 'ab'.repeat(65536))
  await expect.poll(() => screen(page)).toMatch(/intact$/)
  await paste(page, 'x'.repeat(1024 * 1024 + 1))
  await expect.poll(() => screen(page)).toContain('Input queue full')
  await page.keyboard.press('z')
  await expect.poll(() => screen(page)).toMatch(/intact\s+Input queue full.*\n122$/)
  await page.keyboard.press('q')
  await expect.poll(() => screen(page)).toMatch(/~ \$$/)
  await command(page, 'pwd', '/home/user')
})
