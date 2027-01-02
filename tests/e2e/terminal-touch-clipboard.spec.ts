import { expect, type Locator } from '@playwright/test'
import { submit } from './console'
import { FIRST_TERMINAL, openDesktop, windowFrame } from './desktop'
import { PHONE } from './phone'
import { open, screen, sessionState, test, waitForReboot } from './workspace'

test.use(PHONE)

test.skip(
  ({ browserName }) => browserName !== 'chromium',
  'Only Chromium lets a test hold a real touch down',
)

async function touchMenu(canvas: Locator) {
  const page = canvas.page()
  const box = (await canvas.boundingBox())!
  const menu = page.getByRole('group', { name: 'Terminal clipboard' })
  const cdp = await page.context().newCDPSession(page)
  async function hold(x = box.width / 2, y = box.height / 2) {
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: box.x + x, y: box.y + y }],
    })
    // Hold past the browser's long-press gesture, then lift to reveal the menu.
    await page.waitForTimeout(800)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await expect(menu).toBeVisible()
  }
  return { hold, menu }
}

test('holding a word copies it and holding empty space pastes into the current edit', async ({
  page,
}) => {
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
  await expect.poll(() => screen(page)).toMatch(/^peach\n\n~ ❯$/)
  const canvas = windowFrame(page, FIRST_TERMINAL).locator('canvas')
  const { hold, menu } = await touchMenu(canvas)
  await hold(22, 9)
  await menu.getByRole('button', { name: 'Copy' }).tap()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('peach')
  await page.keyboard.type('echo ')
  await hold()
  await menu.getByRole('button', { name: 'Paste' }).tap()
  await expect.poll(() => screen(page)).toMatch(/❯ echo peach$/)
  await page.keyboard.press('Enter')
  await expect.poll(() => screen(page)).toMatch(/echo peach\npeach\n\n~ ❯$/)
})

test('a paste requested before a Console reboot cannot reach the new shell', async ({ page }) => {
  await open(page)
  const { bootId } = await sessionState(page)
  const clipboard = await page.evaluateHandle(() => {
    const started = Promise.withResolvers<void>()
    const text = Promise.withResolvers<string>()
    function readText() {
      started.resolve()
      return text.promise
    }
    Object.defineProperty(navigator, 'clipboard', { value: { readText } })
    return { started: started.promise, finish: text.resolve }
  })
  const { hold, menu } = await touchMenu(page.locator('#terminal .ghostty-webgpu-canvas'))
  await hold()
  await menu.getByRole('button', { name: 'Paste' }).tap()
  await clipboard.evaluate((read) => read.started)
  await submit(page, 'reboot')
  await waitForReboot(page, bootId)
  await clipboard.evaluate((read) => read.finish('stale'))
  await submit(page, 'echo fresh')
  await expect.poll(() => screen(page)).toMatch(/❯ echo fresh\nfresh\n\n~ ❯$/)
})
