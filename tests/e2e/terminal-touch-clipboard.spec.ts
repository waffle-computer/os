import { expect } from '@playwright/test'
import { submit } from './console'
import { FIRST_TERMINAL, openDesktop, windowFrame } from './desktop'
import { PHONE } from './phone'
import { screen, test } from './workspace'

test.use(PHONE)

test('holding a word copies it and holding empty space pastes into the current edit', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'Only Chromium lets a test hold a real touch down')
  await page.addInitScript(() => {
    let value = ''
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        async readText() {
          return value
        },
        async writeText(text: string) {
          value = text
        },
      },
    })
  })
  await openDesktop(page)
  await submit(page, String.raw`printf '\033[2J\033[Hpeach\n'`)
  await expect.poll(() => screen(page)).toMatch(/^peach\n~\n❯$/)
  const canvas = windowFrame(page, FIRST_TERMINAL).locator('canvas')
  const box = (await canvas.boundingBox())!
  const menu = page.getByRole('group', { name: 'Terminal clipboard' })
  const cdp = await page.context().newCDPSession(page)
  async function hold(x: number, y: number) {
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: box.x + x, y: box.y + y }],
    })
    // Hold past the browser's long-press gesture, then lift to reveal the menu.
    await page.waitForTimeout(800)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await expect(menu).toBeVisible()
  }

  await hold(22, 9)
  await menu.getByRole('button', { name: 'Copy' }).tap()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('peach')
  await page.keyboard.type('echo ')
  await hold(box.width / 2, box.height / 2)
  await menu.getByRole('button', { name: 'Paste' }).tap()
  await expect.poll(() => screen(page)).toMatch(/❯ echo peach$/)
  await page.keyboard.press('Enter')
  await expect.poll(() => screen(page)).toMatch(/echo peach\npeach\n~\n❯$/)
})
