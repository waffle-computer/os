import { expect, test, type Locator, type Page } from '@playwright/test'

const secondary = { button: 'right' } as const
const item = (page: Page, name: string) => page.getByRole('menuitem', { name, exact: true })
const task = (page: Page, name: string) =>
  page.getByRole('navigation', { name: 'Taskbar' }).getByRole('button', { name, exact: true })
const terminal = (page: Page) => page.getByRole('textbox', { name: 'Terminal input' })
const title = (page: Page) => page.locator('.wos-win-bar')
const output = (page: Page) => page.locator('.desktop-client[aria-label="Terminal"] canvas:visible')
const prompt = (page: Page) =>
  page.getByRole('list', { name: 'Terminal screen' }).locator('[aria-current="true"]')

async function bounds(locator: Locator) {
  const box = await locator.boundingBox()
  if (!box) throw new Error('Expected a visible menu or trigger')
  return box
}

async function expectBetweenBars(page: Page) {
  const work = await bounds(page.getByRole('main', { name: 'Workspace' }))
  const menu = await bounds(page.getByRole('menu'))
  expect(menu.y).toBeGreaterThan(work.y)
  expect(menu.y + menu.height).toBeLessThan(work.y + work.height)
}

test.beforeEach(async ({ page }) => {
  await page.goto('/')
  await expect(terminal(page)).toBeFocused()
})

test('the system menu navigates live choices and returns typing on dismissal', async ({ page }) => {
  const trigger = page.getByRole('button', { name: 'Waffle OS menu' })
  const menu = page.getByRole('menu', { name: 'Waffle OS menu' })
  const first = item(page, 'Command bar')
  const last = item(page, 'Lock screen')
  const terminalAction = item(page, 'New terminal')
  await trigger.press('Enter')
  await expect(first).toBeFocused()
  await page.keyboard.press('ArrowUp')
  await expect(last).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(first).toBeFocused()
  await page.keyboard.press('End')
  await expect(last).toBeFocused()
  await page.keyboard.press('Home')
  await expect(first).toBeFocused()

  // A host can withdraw and restore an action while the menu is open.
  await terminalAction.evaluate((button: HTMLButtonElement) => {
    button.disabled = true
  })
  await page.keyboard.press('ArrowDown')
  await expect(item(page, 'Workspaces')).toBeFocused()
  await terminalAction.evaluate((button: HTMLButtonElement) => {
    button.disabled = false
  })
  await page.keyboard.press('ArrowUp')
  await expect(terminalAction).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
  await expect(terminal(page)).toBeFocused()
  await trigger.click()
  await expect(first).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(menu).toHaveCount(0)
  await expect(terminal(page)).toBeFocused()
})

test('successive right clicks target the output, wallpaper, taskbar and title', async ({
  page,
}) => {
  const menu = page.getByRole('menu')
  const command = task(page, 'Command bar')
  await output(page).click(secondary)
  await expect(menu).toHaveAccessibleName('Terminal')
  await expect(item(page, 'Maximize')).toBeVisible()
  await expectBetweenBars(page)
  await page.mouse.click(12, 120, secondary)
  await expect(menu).toHaveAccessibleName('Desktop')
  const { width, height } = page.viewportSize()!
  await page.mouse.click(width - 10, height - 60, secondary)
  await expect.poll(async () => (await bounds(menu)).x).toBeGreaterThan(width / 2)
  const corner = await bounds(menu)
  expect(corner.x + corner.width).toBeLessThan(width - 10)
  expect(corner.y + corner.height).toBeLessThan(height - 60)
  await task(page, 'Files').click(secondary)
  await expect(item(page, 'Open Files')).toBeVisible()
  await command.click(secondary)
  await expect(menu).toHaveAccessibleName('Desktop')
  await expect(page.getByRole('combobox')).toHaveCount(0)
  await expectBetweenBars(page)
  await item(page, 'Command bar').click(secondary)
  await expect(menu).toHaveCount(1)
  await expect(page.getByRole('combobox')).toHaveCount(0)
  await title(page).click(secondary)
  await item(page, 'Maximize').click()
  await expect(page.getByRole('button', { name: 'Restore' })).toBeVisible()
  await command.click(secondary)
  await item(page, 'Command bar').click()
  await expect(page.getByRole('combobox')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(terminal(page)).toBeFocused()
})

test('a context request without a pointer press replaces the open menu and its actions', async ({
  page,
}) => {
  await page.mouse.click(12, 120, secondary)
  await expect(page.getByRole('menu')).toHaveAccessibleName('Desktop')
  await task(page, 'Editor').dispatchEvent('contextmenu', { bubbles: true, cancelable: true })
  await expect(page.getByRole('menu')).toHaveAccessibleName('Editor')
  await expect(item(page, 'Open Editor')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('menu')).toHaveCount(0)
  await expect(task(page, 'Editor')).toHaveAttribute('aria-current', 'true')
  await expect(terminal(page)).toHaveCount(1)
})

test('window actions keep their target across overlapping terminals and workspaces', async ({
  page,
}) => {
  await page.keyboard.type('first draft')
  await expect(prompt(page)).toContainText('first draft')
  await title(page).click(secondary)
  await item(page, 'Left Half').click()
  await expect.poll(async () => (await bounds(title(page))).x).toBe(0)
  await title(page).click(secondary)
  await item(page, 'New terminal').click()
  await expect(terminal(page)).toHaveCount(2)
  await expect(terminal(page).last()).toBeFocused()
  await page.keyboard.type('second draft')
  await expect(prompt(page).last()).toContainText('second draft')
  await task(page, 'Terminal').click(secondary)
  await expect(item(page, 'Close window')).toHaveCount(0)
  await item(page, 'Focus Terminal 1').click()
  await expect(terminal(page).first()).toBeFocused()
  await task(page, 'Terminal').click(secondary)
  await item(page, 'Focus Terminal 2').click()
  await expect(terminal(page).last()).toBeFocused()

  // The first frame's title remains exposed above the second.
  await title(page).first().click(secondary)
  await item(page, 'Move to Desktop 2').click()
  await expect(terminal(page)).toHaveCount(1)
  await expect(prompt(page)).toContainText('second draft')
  await task(page, 'Terminal').click(secondary)
  await page.getByRole('menuitem').filter({ hasText: 'Desktop 2' }).click()
  await expect(prompt(page)).toContainText('first draft')
  await output(page).click(secondary)
  await item(page, 'Close window').click()
  await expect(terminal(page)).toHaveCount(0)
  await page.getByRole('button', { name: 'Desktop 1', exact: true }).click()
  await expect(prompt(page)).toContainText('second draft')
  await expect(terminal(page)).toBeFocused()
})

test('edit controls, selected text and Files keep their own context handling', async ({ page }) => {
  const menu = page.getByRole('menu')
  const nativeInput = await terminal(page).evaluate((input) =>
    input.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })),
  )
  expect(nativeInput).toBe(true)
  await expect(menu).toHaveCount(0)
  await task(page, 'Editor').click()
  const text = page.locator('[data-app-id="Editor"] pre')
  const selected = await text.evaluate((target) => {
    const selection = document.getSelection()!
    selection.selectAllChildren(target)
    const native = target.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
    )
    return { native, value: selection.toString() }
  })
  expect(selected.native).toBe(true)
  expect(selected.value).toContain('mountDesktop')
  await expect(menu).toHaveCount(0)
  await task(page, 'Files').click()
  await page.getByRole('button', { name: 'README.md', exact: true }).click(secondary)
  await page
    .getByRole('dialog', { name: 'File actions' })
    .getByRole('button', { name: 'Rename' })
    .click()
  const rename = page.getByRole('dialog', { name: 'Rename' })
  const name = rename.getByLabel('Name')
  await expect(name).toBeFocused()
  await expect(menu).toHaveCount(0)
  await name.fill('my draft')
  await page.locator('[data-app-id="Files"] .wos-win-bar').click(secondary)
  await expect(menu).toHaveAccessibleName('Files')
  await task(page, 'Terminal').dispatchEvent('contextmenu', { bubbles: true, cancelable: true })
  await expect(menu).toHaveAccessibleName('Terminal')
  await page.keyboard.press('Escape')
  await expect(name).toBeFocused()
  await expect(name).toHaveValue('my draft')
  await task(page, 'Command bar').click(secondary)
  await expect(menu).toHaveAccessibleName('Desktop')
  await page.keyboard.press('Escape')
  await expect(name).toBeFocused()
  await name.click(secondary)
  await expect(menu).toHaveCount(0)
})

test('Escape cancels a pending click and lock keeps input exclusive', async ({ page }) => {
  const menu = page.getByRole('menu')
  await page.keyboard.type('not submitted')
  await expect(prompt(page)).toContainText('not submitted')
  await output(page).click(secondary)
  await item(page, 'Close window').hover()
  await page.mouse.down()
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expect(menu).toHaveCount(0)
  await expect(terminal(page)).toBeFocused()
  await expect(prompt(page)).toContainText('not submitted')
  await page.mouse.click(14, 90, secondary)
  await page.keyboard.press('ArrowUp')
  await expect(item(page, 'Lock screen')).toBeFocused()
  await page.keyboard.press('Enter')
  const locked = page.getByRole('dialog', { name: 'Locked' })
  await expect(locked).toBeFocused()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Alt+Shift+Enter')
  await page.keyboard.press('Alt+Shift+q')
  await page.mouse.click(14, 90, secondary)
  await expect(menu).toHaveCount(0)
  await expect(locked).toBeVisible()
  await page.locator('.lock-clock').click()
  await page.getByRole('button', { name: 'Unlock' }).click()
  await expect(prompt(page)).toContainText('not submitted')
  await expect(terminal(page)).toBeFocused()
})

test.describe('short viewport', () => {
  test.use({ viewport: { width: 390, height: 280 } })

  test('both ends remain reachable and Tab dismisses without activation', async ({ page }) => {
    const trigger = task(page, 'Command bar')
    await trigger.focus()
    await trigger.click(secondary)
    const menu = page.getByRole('menu')
    await expect(menu).toBeInViewport({ ratio: 1 })
    await expectBetweenBars(page)
    await page.keyboard.press('End')
    await expect(item(page, 'Lock screen')).toBeFocused()
    await expect(item(page, 'Lock screen')).toBeInViewport({ ratio: 1 })
    await page.keyboard.press('Home')
    await expect(item(page, 'New terminal')).toBeFocused()
    await expect(item(page, 'New terminal')).toBeInViewport({ ratio: 1 })
    await page.keyboard.press('Shift+Tab')
    await expect(menu).toHaveCount(0)
    await expect(trigger).toBeFocused()
    await expect(terminal(page)).toHaveCount(1)
    await expect(page.getByRole('combobox')).toHaveCount(0)
  })
})
