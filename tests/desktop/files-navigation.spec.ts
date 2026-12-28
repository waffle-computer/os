import { expect, test } from '@playwright/test'

test('clicking a file moves focus to its preview and Escape returns to the folder', async ({
  page,
}) => {
  await page.goto('/')
  await page
    .getByRole('navigation', { name: 'Taskbar' })
    .getByRole('button', { name: 'Files', exact: true })
    .click()
  const item = page.getByRole('button', { name: 'README.md', exact: true })
  await item.click()
  const preview = page.getByRole('region', { name: 'README.md' })
  await expect(preview).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(preview).toHaveCount(0)
  await expect(item).toBeVisible()
})
