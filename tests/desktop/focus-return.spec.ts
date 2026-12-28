import { expect, test, type Page } from '@playwright/test'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

async function cancelSearch(page: Page) {
  const shortcut = await button(page, 'Command bar').getAttribute('aria-keyshortcuts')
  await page.keyboard.press(shortcut === 'Meta+P' ? 'Meta+p' : 'Alt+Shift+k')
  const search = page.getByRole('combobox', { name: 'Search commands' })
  await expect(search).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(search).toHaveCount(0)
}

test.beforeEach(async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('textbox', { name: 'Terminal input' })).toBeFocused()
})

test.afterEach(async ({ page }) => expect(await page.pageErrors()).toEqual([]))

test('cancelling keyboard search preserves the caret inside a folder filter', async ({ page }) => {
  await button(page, 'Files').click()
  await button(page, 'Search folder').click()
  const filter = page.getByRole('searchbox', { name: 'Filter this folder' })
  await filter.fill('red')
  await page.keyboard.press('ArrowLeft')
  await cancelSearch(page)
  await expect(filter).toBeFocused()
  await page.keyboard.type('a')
  await expect(filter).toHaveValue('read')
})

test('cancelling keyboard search returns to the selected part of a rename', async ({ page }) => {
  await button(page, 'Files').click()
  await button(page, 'README.md').press('F2')
  const name = page.getByRole('dialog', { name: 'Rename' }).getByLabel('Name')
  await expect(name).toBeFocused()
  await name.fill('my draft.md')
  await name.evaluate((input: HTMLInputElement) => input.setSelectionRange(3, 8))
  await cancelSearch(page)
  await expect(name).toBeFocused()
  await page.keyboard.type('notes')
  await expect(name).toHaveValue('my notes.md')
})

test('Shift+Tab returns to a taskbar button created in another document', async ({ page }) => {
  // Reproduce a popup's adopted controls in the standalone desktop.
  const bar = page.getByRole('navigation', { name: 'Taskbar' })
  await bar.evaluate((node) => {
    const frame = document.createElement('iframe')
    frame.hidden = true
    document.body.append(frame)
    const control = frame.contentDocument!.createElement('button')
    control.textContent = 'Adopted task'
    node.append(control)
    control.focus()
  })
  const control = button(page, 'Adopted task')
  await expect(control).toBeFocused()
  await control.dispatchEvent('contextmenu')
  await expect(page.getByRole('menuitem', { name: 'New terminal' })).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(page.getByRole('menu')).toHaveCount(0)
  await expect(control).toBeFocused()
})
