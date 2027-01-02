import { expect, type Page } from '@playwright/test'

export function task(page: Page, name: string) {
  return page
    .getByRole('navigation', { name: 'Taskbar' })
    .getByRole('button', { name, exact: true })
}

export async function openPreview(page: Page) {
  await task(page, 'Files').click()
  const item = page.getByRole('button', { name: 'README.md', exact: true })
  await item.click()
  const preview = page.getByRole('region', { name: 'README.md' })
  await expect(preview).toBeFocused()
  return { item, preview }
}

export async function closeFiles(page: Page) {
  await page
    .locator('.wos-win[data-app-id="Files"]')
    .getByRole('button', { name: 'Close window' })
    .click()
}
