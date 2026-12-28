import { expect, test, type Page } from '@playwright/test'

function task(page: Page, name: string) {
  return page
    .getByRole('navigation', { name: 'Taskbar' })
    .getByRole('button', { name, exact: true })
}

async function openPreview(page: Page) {
  await page.goto('/')
  await task(page, 'Files').click()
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
  await task(page, 'Files').click()
  await expect(preview).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(preview).toHaveCount(0)
  await expect(item).toBeVisible()
})

async function switchToTerminal(page: Page, blur: boolean) {
  await page.goto('/')
  const terminal = page.getByRole('textbox', { name: 'Terminal input' })
  await expect(terminal).toBeFocused()
  await task(page, 'Files').click()
  const item = page.getByRole('button', { name: 'README.md', exact: true })
  // Select the other client in the same turn, before the file read can resolve.
  await item.evaluate(
    (button: HTMLButtonElement, { input, blur }) => {
      button.click()
      input.focus()
      if (blur) input.blur()
    },
    { input: await terminal.elementHandle(), blur },
  )
  const preview = page.getByRole('region', { name: 'README.md' })
  await expect(preview).toBeAttached()
  await expect(preview).not.toBeFocused()
  await expect(task(page, 'Terminal')).toHaveAttribute('aria-current', 'true')
  return terminal
}

test('a pending preview leaves focus in a newly selected terminal', async ({ page }) => {
  const terminal = await switchToTerminal(page, false)
  await expect(terminal).toBeFocused()
})

test('a pending preview cannot reclaim the active window after the terminal input blurs', async ({
  page,
}) => {
  await switchToTerminal(page, true)
})

test('Escape from the folder filter returns keyboard focus to Search folder', async ({ page }) => {
  await page.goto('/')
  await task(page, 'Files').click()
  const search = page.getByRole('button', { name: 'Search folder' })
  await search.click()
  const filter = page.getByRole('searchbox', { name: 'Filter this folder' })
  await expect(filter).toBeFocused()
  await filter.fill('read')
  await page.keyboard.press('Escape')
  await expect(filter).toHaveCount(0)
  await expect(search).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(filter).toBeFocused()
  await expect(filter).toHaveValue('')
})
