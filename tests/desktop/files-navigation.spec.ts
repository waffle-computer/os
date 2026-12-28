import { expect, test, type Page } from '@playwright/test'

function launcher(page: Page) {
  return page
    .getByRole('navigation', { name: 'Taskbar' })
    .getByRole('button', { name: 'Files', exact: true })
}

async function openPreview(page: Page) {
  await page.goto('/')
  await launcher(page).click()
  const item = page.getByRole('button', { name: 'README.md', exact: true })
  await item.click()
  const preview = page.getByRole('region', { name: 'README.md' })
  await expect(preview).toBeFocused()
  return { item, preview }
}

test('clicking a file moves focus to its preview and Escape returns to the folder', async ({
  page,
}) => {
  const { item, preview } = await openPreview(page)
  await page.keyboard.press('Escape')
  await expect(preview).toHaveCount(0)
  await expect(item).toBeVisible()
})

test('reopening Files restores preview focus so Escape returns to the folder', async ({ page }) => {
  const { item, preview } = await openPreview(page)
  await page
    .locator('.wos-win[data-app-id="Files"]')
    .getByRole('button', { name: 'Close window' })
    .click()
  await expect(preview).toHaveCount(0)
  await launcher(page).click()
  await expect(preview).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(preview).toHaveCount(0)
  await expect(item).toBeVisible()
})

test('a pending preview leaves focus in a newly selected terminal', async ({ page }) => {
  await page.goto('/')
  const terminal = page.getByRole('textbox', { name: 'Terminal input' })
  await expect(terminal).toBeFocused()
  await launcher(page).click()
  const item = page.getByRole('button', { name: 'README.md', exact: true })
  // Select the other client in the same turn, before the file read can resolve.
  await item.evaluate(
    (button: HTMLButtonElement, input) => {
      button.click()
      input.focus()
    },
    await terminal.elementHandle(),
  )
  await expect(page.getByRole('region', { name: 'README.md' })).toBeAttached()
  await expect(terminal).toBeFocused()
})
