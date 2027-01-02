import { expect, test, type Locator } from '@playwright/test'

const secondary = { button: 'right' } as const

/** Observe the real click as it leaves the client, before the desktop can claim it. */
async function claimsMenu(client: Locator, canvas: Locator) {
  const observed = await client.evaluateHandle((element) => {
    const state: { claimed?: boolean } = {}
    element.addEventListener(
      'contextmenu',
      (event) => {
        state.claimed = event.defaultPrevented
      },
      { once: true },
    )
    return state
  })
  try {
    await canvas.click(secondary)
    return await observed.evaluate((state) => state.claimed)
  } finally {
    await observed.dispose()
  }
}

test('Ghostty keeps its selection across a menu focus change and releases empty right clicks', async ({
  page,
}) => {
  await page.goto('/')
  const client = page.locator('.desktop-client[aria-label="Terminal"]')
  const canvas = client.locator('canvas:visible')
  const field = client.getByRole('textbox')
  const task = page
    .getByRole('navigation', { name: 'Taskbar' })
    .getByRole('button', { name: 'Terminal' })
  await expect(field).toBeFocused()
  await expect(canvas).toBeVisible()
  await page.evaluate(() => document.fonts.ready.then(() => undefined))
  await canvas.dblclick({ position: { x: 36, y: 10 } })
  expect(await claimsMenu(client, canvas)).toBe(true)
  await expect(page.getByRole('menu')).toHaveCount(0)
  await task.click(secondary)
  await expect(page.getByRole('menu', { name: 'Terminal' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(field).toBeFocused()
  expect(await claimsMenu(client, canvas)).toBe(true)
  await expect(page.getByRole('menu')).toHaveCount(0)
  await canvas.click()
  expect(await claimsMenu(client, canvas)).toBe(false)
})
