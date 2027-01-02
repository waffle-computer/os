import { expect } from '@playwright/test'
import { INPUT_CAPACITY, INPUT_QUEUE_FULL } from '../../src/session/terminal-io'
import { NOTICE } from '../../src/ui/recovery'
import { cat, command, paste, rendered, screen, start } from './console'
import { raw } from './raw'
import { confirmBar, test } from './workspace'

for (const key of ['q', 'k']) {
  test(`bash restores PTY echo and SIGINT cleanly after raw ${key === 'q' ? 'exit' : 'SIGKILL'}`, async ({
    page,
  }) => {
    await start(page)
    await raw(page)
    await page.keyboard.press('z')
    await expect.poll(() => screen(page)).toMatch(/122$/)
    await page.keyboard.press(key)
    await expect.poll(() => screen(page)).toMatch(key === 'q' ? /~ ❯$/ : /~ ✗$/)
    await cat(page)
    await page.keyboard.type('hello')
    await expect.poll(() => screen(page)).toMatch(/\nhello$/)
    await page.keyboard.press('Enter')
    await expect.poll(() => screen(page)).toMatch(/\nhello\nhello$/)
    await page.keyboard.press('Control+c')
    await expect.poll(() => screen(page)).toMatch(/~ ✗$/)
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
  await expect.poll(() => screen(page)).toMatch(/~ ❯$/)
})

test('large paste is delivered intact and overflow rejects the entire block', async ({ page }) => {
  await start(page)
  await raw(page)
  await paste(page, 'p' + 'ab'.repeat(65536))
  await expect.poll(() => screen(page)).toMatch(/intact$/)
  await paste(page, 'x'.repeat(INPUT_CAPACITY + 1))
  const notice = confirmBar(page, NOTICE)
  await expect(notice).toContainText(INPUT_QUEUE_FULL)
  await rendered(page)
  await page.keyboard.press('z')
  // Showing the bar can resize the PTY. Only the guest's SIGWINCH reports may intervene.
  await expect.poll(() => screen(page)).toMatch(/intact\n(?:size \d+x\d+\n)*122$/)
  await notice.getByRole('button', { name: 'Dismiss' }).click()
  await rendered(page)
  await page.keyboard.press('q')
  await expect.poll(() => screen(page)).toMatch(/~ ❯$/)
  await command(page, 'pwd', '/home/user')
})
