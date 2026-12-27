import { expect, test, type Page } from '@playwright/test'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

test.beforeEach(async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('textbox', { name: 'Terminal input' })).toBeVisible()
})

test.afterEach(async ({ page }) => expect(await page.pageErrors()).toEqual([]))

test('Files keeps editing keys in its fields and opens actions only on the focused item', async ({
  page,
}) => {
  await button(page, 'Files').click()
  const file = button(page, 'README.md')
  await file.press('F2')
  const name = page.getByRole('textbox', { name: 'Name', exact: true })
  await expect(name).toHaveValue('README.md')
  await name.selectText()
  await name.press('Delete')
  await expect(name).toHaveValue('')
  await name.press('Escape')
  await expect(file).toBeFocused()
  await file.press('Delete')
  const dialog = page.getByRole('dialog', { name: 'Delete' })
  await expect(dialog).toContainText('README.md')
  await expect(button(page, 'Cancel')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(file).toBeFocused()
  const shortcut = await button(page, 'Command bar').getAttribute('aria-keyshortcuts')
  await file.press(shortcut === 'Meta+P' ? 'Meta+p' : 'Alt+Shift+k')
  await expect(page.getByRole('combobox', { name: 'Search commands' })).toBeFocused()
  await page.keyboard.press('Escape')
  await button(page, 'Search folder').click()
  const filter = page.getByRole('searchbox', { name: 'Filter this folder' })
  await filter.fill('read')
  await filter.selectText()
  await filter.press('Delete')
  await expect(filter).toHaveValue('')
  await expect(dialog).toHaveCount(0)
})

test('Settings shows shared modifiers once and keeps every alternative in the accessible label', async ({
  page,
}) => {
  await button(page, 'Settings').click()
  await button(page, 'Shortcuts').click()
  const definition = page
    .locator('dl > div')
    .filter({ has: page.getByText('Move window', { exact: true }) })
  const caps = definition.locator('kbd')
  const mac = (await button(page, 'Command bar').getAttribute('aria-keyshortcuts')) === 'Meta+P'
  const modifiers = mac ? ['⌥', '⇧'] : ['Alt', 'Shift']
  await expect(caps).toHaveText(modifiers.concat(['←', '→', '↑', '↓']))
  await expect(definition.locator('.sr-only')).toHaveText(
    mac
      ? '⌥ ⇧ ← or ⌥ ⇧ → or ⌥ ⇧ ↑ or ⌥ ⇧ ↓'
      : 'Alt+Shift+ArrowLeft or Alt+Shift+ArrowRight or Alt+Shift+ArrowUp or Alt+Shift+ArrowDown',
  )
})
