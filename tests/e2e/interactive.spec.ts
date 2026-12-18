import { expect, type Page } from '@playwright/test'
import { halted, ready, test } from './workspace'
import { settle } from './settle'
import { cat, command, screen, start, submit } from './console'

test('Ctrl-D deletes forward on a nonempty line and closes an empty prompt', async ({ page }) => {
  await start(page)
  await page.keyboard.type('pxwd')
  await page.keyboard.press('Home')
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Control+d')
  await submit(page, '')
  await expect.poll(() => screen(page)).toMatch(/~ \$ pwd\n\/home\/user\n~ \$$/)
  await page.keyboard.press('Control+d')
  await halted(page)
})

test('cat releases buffered bytes without newline, then reads EOF at an empty line', async ({
  page,
}) => {
  await start(page)
  await cat(page)
  await page.keyboard.type('maple')
  await expect.poll(() => screen(page)).toMatch(/\nmaple$/)
  await page.keyboard.press('Control+d')
  await expect.poll(() => screen(page)).toMatch(/\nmaplemaple$/)
  await page.keyboard.press('Control+d')
  await ready(page)
  await cat(page)
  await page.keyboard.press('Control+d')
  await ready(page)
  await command(page, 'pwd', '/home/user')
})

test('Ctrl-C interrupts a running Python CPU loop and restores editing', async ({ page }) => {
  test.setTimeout(180_000)
  await start(page)
  await submit(
    page,
    `python3 -c 'import signal;signal.signal(signal.SIGINT,signal.SIG_DFL);print("spin", flush=True);exec("while True: pass")'`,
  )
  await expect.poll(() => screen(page), { timeout: 120_000 }).toMatch(/\nspin$/)
  await page.keyboard.press('Control+c')
  await expect.poll(() => screen(page)).toMatch(/~ \$$/)
  await command(page, 'pwd', '/home/user')
})

/** Collects the stack of every stream reader the page releases, its dependencies included. */
async function watchReleases(page: Page) {
  await page.addInitScript(() => {
    const released: string[] = []
    const release = ReadableStreamDefaultReader.prototype.releaseLock
    ReadableStreamDefaultReader.prototype.releaseLock = function () {
      released.push(new Error('released').stack ?? '')
      release.call(this)
    }
    Object.assign(window, { released })
  })
  return () => page.evaluate(() => (window as unknown as { released: string[] }).released)
}

test('reset and close both interrupt blocked reads and allow another session', async ({ page }) => {
  const released = await watchReleases(page)
  await start(page)
  await cat(page)
  await submit(page, 'before reset')
  await expect.poll(() => screen(page)).toContain('before reset\nbefore reset')
  await settle(page, 'Reset', (s) => s.resetHome())
  await expect(page.getByRole('status')).toContainText('Home reset.')
  await ready(page)
  await cat(page)
  await submit(page, 'before close')
  await expect.poll(() => screen(page)).toContain('before close\nbefore close')
  await settle(page, 'Close', (s) => s.close())
  await halted(page)
  await page.keyboard.press('Enter')
  await ready(page)
  await command(page, 'pwd', '/home/user')
  // WebKit can freeze the page for good in releaseLock(): https://bugs.webkit.org/show_bug.cgi?id=326046
  expect(await released()).toEqual([])
})
