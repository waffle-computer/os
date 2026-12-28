import { expect, test, type Page } from '@playwright/test'
import { LayoutMode } from '../../src/wm'
import { chooseLayout, task } from '../e2e/desktop-controls'

const terminal = (page: Page) => page.getByRole('textbox', { name: 'Terminal input' })
const settings = (page: Page) => page.locator('.wos-win[data-app-id="Settings"]')
const minimize = (page: Page) => settings(page).getByRole('button', { name: 'Minimize' })
const prompt = (page: Page) =>
  page.getByRole('list', { name: 'Terminal screen' }).locator('[aria-current="true"]')

test.beforeEach(async ({ page }) => {
  await page.goto('/')
  await expect(terminal(page)).toBeVisible()
  await task(page, 'Settings').click()
  await chooseLayout(page, LayoutMode.Tiling)
  await task(page, 'Terminal').click()
  await expect(terminal(page)).toBeFocused()
  await page.keyboard.type('before')
  await expect(prompt(page)).toHaveText(/❯ before$/)
})

async function continueTyping(page: Page) {
  await expect(settings(page)).toBeHidden()
  await expect(task(page, 'Settings')).toHaveAttribute('data-running', 'true')
  await expect(terminal(page)).toBeFocused()
  await page.keyboard.type('after')
  await expect(prompt(page)).toHaveText(/❯ beforeafter$/)
}

for (const key of ['Enter', 'Space']) {
  test(`minimizing the other tile with ${key} returns typing to Terminal`, async ({ page }) => {
    await minimize(page).focus()
    await expect(minimize(page)).toBeFocused()
    await expect(task(page, 'Terminal')).toHaveAttribute('aria-current', 'true')
    await page.keyboard.press(key)
    await continueTyping(page)
  })
}

test.describe('touchscreen desktop', () => {
  test.use({ hasTouch: true })

  test('tapping Minimize on the other tile keeps typing in Terminal', async ({ page }) => {
    await minimize(page).tap()
    await continueTyping(page)
  })
})
