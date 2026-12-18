import { expect, type Page } from '@playwright/test'
import { command, screen, start } from './console'
import { current, ready, test } from './workspace'

const line = (page: Page, text: string) =>
  expect.poll(async () => (await screen(page)).split('\n').at(-1)).toBe(`~ $ ${text}`.trimEnd())

async function reload(page: Page) {
  // Files reach the disk a little after they are written.
  const session = await current(page)
  expect(await session.evaluate((s) => s.checkpoint())).toMatchObject({ ok: true })
  await page.reload()
  await ready(page)
}

test('Up and Down still reach earlier commands after a reload', async ({ page }) => {
  await start(page)
  await command(page, 'echo first', 'first')
  await reload(page)
  await command(page, 'echo second', 'second')

  await reload(page)
  await page.keyboard.press('ArrowUp')
  await line(page, 'echo second')
  await page.keyboard.press('ArrowUp')
  await line(page, 'echo first')
  await page.keyboard.press('ArrowDown')
  await line(page, 'echo second')
  await page.keyboard.press('ArrowDown')
  await line(page, '')
})
