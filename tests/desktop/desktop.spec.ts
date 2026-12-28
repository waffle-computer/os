import { expect, test, type Page, type Locator } from '@playwright/test'
import { typeLikeAMac } from '../mac-keyboard'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const item = (page: Page, name: string) => page.getByRole('menuitem', { name, exact: true })
const task = (page: Page, name: string) =>
  page.getByRole('navigation', { name: 'Taskbar' }).getByRole('button', { name, exact: true })
const commandSearch = (page: Page) =>
  page.getByRole('combobox', { name: 'Search commands', exact: true })
const result = (page: Page, name: string) =>
  page.getByRole('listbox', { name: 'Results' }).getByRole('option', { name, exact: true })
const terminal = (root: Page | Locator) => root.getByRole('textbox', { name: 'Terminal input' })
const terminalScreen = (page: Page) => page.getByRole('list', { name: 'Terminal screen' })
const promptLine = (page: Page) => terminalScreen(page).locator('[aria-current="true"]')
const topBar = (page: Page) => page.locator('.desktop-top')
const bottomBar = (page: Page) => page.locator('.desktop-bottom')
const errors = new WeakMap<Page, string[]>()

test.beforeEach(async ({ page }) => {
  const seen: string[] = []
  errors.set(page, seen)
  page.on('pageerror', (error) => seen.push(error.message))
  await typeLikeAMac(page.context())
  await page.goto('/')
  await expect(terminal(page)).toBeVisible()
})

test.afterEach(({ page }) => expect(errors.get(page)).toEqual([]))

async function pick(page: Page, query: string, title: string) {
  await task(page, 'Command bar').click()
  await commandSearch(page).fill(query)
  await result(page, title).click()
}
async function rect(locator: Locator) {
  const box = await locator.boundingBox()
  if (!box) throw new Error('Expected a visible control')
  return box
}

async function expectClockAtRight(page: Page) {
  const clock = topBar(page).locator('.desktop-time')
  await expect(clock).toBeInViewport({ ratio: 1 })
  const box = await rect(clock)
  expect(page.viewportSize()!.width - box.x - box.width).toBeLessThanOrEqual(20)
}

async function expectTouchTargets(...targets: Locator[]) {
  for (const target of targets) {
    const { width, height } = await rect(target)
    expect(Math.min(width, height)).toBeGreaterThanOrEqual(44)
  }
}

test('one shell maximizes between the compact top bar and taskbar in every layout', async ({
  page,
}) => {
  const viewport = page.viewportSize()!
  const top = await rect(topBar(page)),
    bottom = await rect(bottomBar(page))
  expect(top).toEqual({ x: 0, y: 0, width: viewport.width, height: 28 })
  expect(bottom).toEqual({ x: 0, y: viewport.height - 36, width: viewport.width, height: 36 })
  await expect(page.locator('.wos-win')).toHaveCount(1)
  await expect(terminalScreen(page)).toContainText('Layout Floating')
  const rows = terminalScreen(page).getByRole('listitem')
  await expect(rows.filter({ hasText: /[▀▄]/ })).toHaveCount(5)
  await expect(rows.nth(3)).toHaveText(/▀{12}\s+OS\s+Waffle OS/)
  await terminal(page).pressSequentially('echo my project')
  await terminal(page).press('Enter')
  await expect(rows.filter({ hasText: /^my project$/ })).toHaveCount(1)
  await terminal(page).press('Control+p')
  await expect(promptLine(page)).toHaveText(/❯ echo my project$/)
  for (const name of ['Floating', 'Tiling', 'Scrolling']) {
    await pick(page, 'layout', name)
    await expect(terminalScreen(page)).toContainText('Layout ' + name)
    await button(page, 'Maximize').click()
    await expect
      .poll(() => rect(page.locator('.wos-win')))
      .toEqual({ x: 0, y: top.height, width: viewport.width, height: bottom.y - top.height })
    await button(page, 'Restore').click()
    await expect(promptLine(page)).toHaveText(/❯ echo my project$/)
  }
})

test('only the logo and workspaces stay beside the clock after full screen', async ({ page }) => {
  const top = topBar(page)
  await expect(top.getByRole('button')).toHaveCount(5)
  await expect(top.getByRole('button', { name: /layout|themes|lock|command|search/i })).toHaveCount(
    0,
  )
  await expectClockAtRight(page)
  await terminal(page).press('Alt+Shift+f')
  const exit = top.getByRole('button', { name: 'Exit full screen' })
  await expect(exit).toBeVisible()
  await expectClockAtRight(page)
  await exit.click()
  await page.keyboard.type('draft')
  await expect(promptLine(page)).toHaveText(/❯ draft$/)
  await expect(exit).toHaveCount(0)
  await expect(button(page, 'Maximize')).toBeVisible()
  await expectClockAtRight(page)
  await page.keyboard.press('Alt+Shift+f')
  await exit.press('Enter')
  await page.keyboard.type(' continued')
  await expect(promptLine(page)).toHaveText(/❯ draft continued$/)
  await expect(exit).toHaveCount(0)
})

test('the taskbar shows icons and reveals labels on hover and focus', async ({ page }) => {
  await expect(page.locator('.fixture-terminal')).toHaveCSS('padding', '0px')
  await expect(button(page, 'Waffle OS menu')).toHaveText('')
  await expect(bottomBar(page).getByRole('button')).toHaveCount(5)
  await expect(bottomBar(page).locator('img')).toHaveCount(5)
  const tooltip = page.getByRole('tooltip')
  await expect(tooltip).toHaveCount(0)
  const files = task(page, 'Files')
  await files.hover()
  await expect(tooltip).toHaveText('Files')
  await expect(tooltip).toBeInViewport({ ratio: 1 })
  await expect(files).toHaveAccessibleDescription('Files')
  await page.mouse.move(50, 60)
  await page.keyboard.press('Tab')
  await task(page, 'Settings').focus()
  await expect(tooltip).toHaveText('Settings')
  await expect(task(page, 'Settings')).toHaveAccessibleDescription('Settings')
  await page.keyboard.press('Escape')
  await expect(tooltip).toHaveCount(0)
  await expect(task(page, 'Settings')).toBeFocused()
  await page.keyboard.press('Enter')
  await page
    .getByRole('navigation', { name: 'Settings' })
    .getByRole('button', { name: 'Desktop' })
    .click()
  const first = page.locator('.settings-options').first()
  const row = first.locator('.settings-row').first()
  await row.hover()
  expect((await rect(row)).width).toBe((await rect(first)).width)
  await expect(row).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
})

test('hosted shortcuts open one search and act on the captured client', async ({ page }) => {
  const shortcut = await task(page, 'Command bar').getAttribute('aria-keyshortcuts')
  const chord = shortcut === 'Meta+P' ? 'Meta+p' : 'Alt+Shift+k'
  await terminal(page).press(chord)
  await expect(commandSearch(page)).toBeFocused()
  await page.keyboard.press(chord)
  await expect(commandSearch(page)).toHaveCount(0)
  await expect(terminal(page)).toBeFocused()
  await button(page, 'Waffle OS menu').click()
  await expect(item(page, 'Command bar')).toBeFocused()
  await page.keyboard.press(chord)
  await expect(commandSearch(page)).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect(task(page, 'Settings')).toHaveAttribute('aria-current', 'true')
  await pick(page, 'right half', 'Right Half')
  const half = page.locator('.wos-win[data-app-id="Settings"]')
  await expect.poll(async () => (await rect(half)).x).toBe(page.viewportSize()!.width / 2)
  await expect(task(page, 'Terminal')).toHaveAttribute('data-running', 'true')
  await expect(task(page, 'Terminal')).not.toHaveAttribute('aria-current', 'true')
})

test('the Apple key label and actual Command+P binding agree', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'platform', { value: 'MacIntel' })
  })
  await page.reload()
  const launcher = task(page, 'Command bar')
  await launcher.hover()
  const tooltip = page.getByRole('tooltip')
  await expect(tooltip).toBeVisible()
  await expect(tooltip.locator('kbd')).toHaveText(/⌘\s*P/)
  await terminal(page).press('Meta+p')
  await expect(commandSearch(page)).toBeFocused()
  await page.keyboard.press('Meta+p')
  await expect(commandSearch(page)).toHaveCount(0)
  await expect(terminal(page)).toBeFocused()
})

test('rooted Files and command search see the same create, rename and delete', async ({ page }) => {
  await task(page, 'Files').click()
  await button(page, 'New file').click()
  const form = page.locator('form.wf-form')
  await form.getByLabel('Name').fill('breakfast.txt')
  await form.getByLabel('File contents').fill('Waffles and tea')
  await button(page, 'Create').click()
  await expect(button(page, 'breakfast.txt')).toBeVisible()
  await pick(page, 'breakfast', 'breakfast.txt')
  await expect(page.locator('.wf-preview')).toContainText('Waffles and tea')
  await button(page, 'Rename').click()
  await form.getByLabel('Name').fill('brunch.txt')
  await form.locator('[type=submit]').click()
  await expect(button(page, 'brunch.txt')).toBeVisible()
  await expect(button(page, 'breakfast.txt')).toHaveCount(0)
  await task(page, 'Command bar').click()
  await commandSearch(page).fill('.txt')
  await expect(result(page, 'brunch.txt')).toBeVisible()
  await expect(result(page, 'breakfast.txt')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await button(page, 'brunch.txt').click()
  await expect(page.locator('.wf-preview')).toContainText('Waffles and tea')
  await button(page, 'Delete').click()
  await form.getByText('Cancel').click()
  await button(page, 'Delete').click()
  await form.locator('[type=submit]').click()
  await expect(form).toBeHidden()
  await expect(button(page, 'brunch.txt')).toHaveCount(0)
  await task(page, 'Command bar').click()
  await expect(commandSearch(page)).toBeFocused()
  await expect(result(page, 'README.md')).toHaveCount(0)
  // Request file results and wait for a known file before checking absence.
  await commandSearch(page).fill('.md')
  await expect(result(page, 'README.md')).toBeAttached()
  await commandSearch(page).fill('brunch.txt')
  await expect(result(page, 'brunch.txt')).toHaveCount(0)
})

async function loseCaptureBeforeRelease(page: Page) {
  // Blink can signal capture loss on the last motion before the real pointerup.
  await page.evaluate(() => {
    window.addEventListener(
      'pointerup',
      (up) => {
        up.target!.dispatchEvent(new PointerEvent('lostpointercapture', up))
      },
      { capture: true, once: true },
    )
  })
}

test('free drops keep their position when mouse capture ends before release', async ({ page }) => {
  await task(page, 'Settings').click()
  await task(page, 'Files').click()
  await task(page, 'Editor').click()
  const editor = page.locator('.wos-win[data-app-id="Editor"]')
  const bar = editor.locator('.wos-win-bar')
  for (const [dx, dy] of [
    [-67, -28],
    [-35, -17],
    [90, 38],
  ] as const) {
    const before = await rect(editor)
    const grip = await rect(bar)
    const x = Math.round(grip.x + grip.width / 2)
    const y = Math.round(grip.y + grip.height / 2)
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + dx, y + dy, { steps: 6 })
    await expect(editor).toHaveClass(/is-held/)
    await loseCaptureBeforeRelease(page)
    await page.mouse.up()
    await expect(editor).not.toHaveClass(/is-held/)
    await expect.poll(() => rect(editor)).toEqual({ ...before, x: before.x + dx, y: before.y + dy })
  }
})

test('dragging snaps, and moving in overview preserves the same terminal input', async ({
  page,
}) => {
  const title = page.locator('.wos-win-bar')
  await terminal(page).pressSequentially('unfinished line')
  const b = await rect(title)
  await page.mouse.move(b.x + b.width / 2, b.y + 12)
  await page.mouse.down()
  await page.mouse.move(2, 312, { steps: 10 })
  await expect(page.locator('.wos-wm-hint.is-shown')).toBeVisible()
  await page.mouse.up()
  await expect
    .poll(async () => (await rect(page.locator('.wos-win'))).width)
    .toBe(page.viewportSize()!.width / 2)
  await button(page, 'All workspaces').click()
  await loseCaptureBeforeRelease(page)
  await page.locator('.space-clients button').dragTo(button(page, 'Open Desktop 2'))
  await expect(page.locator('.space').nth(1)).toContainText('Terminal')
  await button(page, 'Open Desktop 2').click()
  await expect(promptLine(page)).toHaveText(/❯ unfinished line$/)
  await button(page, 'Desktop 1').click()
  await expect(terminal(page)).toHaveCount(0)
  await button(page, 'Desktop 2').click()
  await expect(promptLine(page)).toHaveText(/❯ unfinished line$/)
  await expect(terminal(page)).toBeFocused()
})

test('change the theme, lock and unlock without running background commands', async ({ page }) => {
  await task(page, 'Settings').click()
  await button(page, 'Desktop').click()
  const logo = await rect(button(page, 'Waffle OS menu'))
  await page.mouse.click(logo.x + logo.width / 2, 0)
  const menu = page.getByRole('menu', { name: 'Waffle OS menu' })
  const bounds = await rect(menu)
  expect(bounds.y).toBe((await rect(topBar(page))).height + 6)
  expect(bounds.width).toBeLessThan(page.viewportSize()!.width / 3)
  await expect(
    menu.getByRole('menuitem', { name: /layout|floating|tiling|scrolling/i }),
  ).toHaveCount(0)
  await item(page, 'Themes').click()
  await expect(menu).toBeHidden()
  await expect(page.getByRole('region', { name: 'Appearance' })).toBeVisible()
  await expect(page.getByRole('navigation', { name: 'Settings' })).toHaveCount(1)
  await button(page, 'Everforest').click()
  await expect(page.locator('#desktop')).toHaveAttribute('data-theme', 'everforest')
  await expect(terminalScreen(page)).toContainText('Theme Everforest')
  await pick(page, 'lock', 'Lock screen')
  const locked = page.getByRole('dialog', { name: 'Locked' })
  await expect(locked).toBeFocused()
  await page.keyboard.press('Alt+Shift+Enter')
  await page.keyboard.press('Tab')
  const clock = locked.locator('.lock-clock')
  await expect(clock).toBeFocused()
  await page.keyboard.press('Alt+Shift+Space')
  await expect(clock).toBeVisible()
  await page.keyboard.press('Enter')
  const unlock = button(page, 'Unlock')
  await expect(unlock).toBeVisible()
  await unlock.press('Alt+Shift+Space')
  await expect(unlock).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(locked).toBeHidden()
  await expect(page.locator('.wos-win')).toHaveCount(2)
  await button(page, 'Desktop').click()
  await expect(button(page, 'Floating')).toHaveAttribute('aria-pressed', 'true')
  await page.reload()
  await expect(page.locator('#desktop')).toHaveAttribute('data-theme', 'everforest')
})

test('the top bar and Settings follow the clock switch without reopening either view', async ({
  page,
}) => {
  await task(page, 'Settings').click()
  await button(page, 'Desktop').click()
  const clock = topBar(page).locator('.desktop-time')
  const toggle = page.getByRole('switch', { name: '24-hour clock' })
  const twelveHour = /\d{1,2}:\d{2}\s[AP]M$/
  const twentyFourHour = /\d{2}:\d{2}$/
  await expect(toggle).toBeChecked()
  await toggle.press('Space')
  await expect(toggle).not.toBeChecked()
  await expect(toggle).toHaveAccessibleDescription(twelveHour)
  await expect(clock).toHaveText(twelveHour)
  await expect(toggle).toBeFocused()
  await toggle.press('Space')
  await expect(toggle).toBeChecked()
  await expect(toggle).toHaveAccessibleDescription(twentyFourHour)
  await expect(clock).toHaveText(twentyFourHour)
})

test('Settings, the layout shortcut and the command bar share one selection', async ({ page }) => {
  await task(page, 'Settings').click()
  await button(page, 'Desktop').click()
  await button(page, 'Scrolling').click()
  await expect(button(page, 'Scrolling')).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('Alt+Shift+Space')
  await expect(button(page, 'Tiling')).toHaveAttribute('aria-pressed', 'true')
  await task(page, 'Command bar').click()
  await commandSearch(page).fill('layout')
  await expect(result(page, 'Tiling')).toHaveAccessibleDescription('Current')
  await result(page, 'Floating').click()
  await expect(button(page, 'Floating')).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: /^Lock screen/ }).click()
  await expect(page.getByRole('dialog', { name: 'Locked' })).toBeVisible()
})

test.describe('touch', () => {
  test.use({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } })
  test('the task strip scrolls between fixed controls without shrinking touch targets', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 260, height: 720 })
    const strip = bottomBar(page).locator('.tasks')
    expect(await strip.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true)
    const first = task(page, 'Terminal')
    const last = task(page, 'Settings')
    await last.tap()
    await expect(last).toHaveAttribute('aria-current', 'true')
    await expect(last).toBeInViewport({ ratio: 1 })
    await first.tap()
    await expect(first).toHaveAttribute('aria-current', 'true')
    await expect(first).toBeInViewport({ ratio: 1 })
    await expectTouchTargets(task(page, 'Command bar'), first, last, task(page, 'App overview'))
    await expect(task(page, 'Command bar')).toBeInViewport({ ratio: 1 })
    await expect(task(page, 'App overview')).toBeInViewport({ ratio: 1 })
  })

  test('one visible client, the live card picker, and a reachable command bar', async ({
    page,
  }) => {
    await task(page, 'Files').tap()
    await expect(button(page, 'New file')).toBeVisible()
    await expectClockAtRight(page)
    await expectTouchTargets(
      task(page, 'Command bar'),
      button(page, 'New file'),
      button(page, 'Waffle OS menu'),
      button(page, 'All workspaces'),
    )
    await task(page, 'Settings').tap()
    await button(page, 'Desktop').tap()
    await button(page, 'Waffle OS menu').tap()
    await expectTouchTargets(item(page, 'Themes'), item(page, 'Lock screen'))
    await item(page, 'Themes').tap()
    await expect(button(page, 'Nord')).toBeVisible()
    await expect(page.locator('.wos-win:visible')).toHaveCount(1)
    await task(page, 'App overview').tap()
    await expect(page.locator('.wos-card:not(.wos-card-action)')).toHaveCount(3)
    await page.locator('.wos-card[aria-label="Settings"]').tap()
    await expect(page.locator('.wos-overview')).toBeHidden()
    await task(page, 'Command bar').tap()
    await commandSearch(page).fill('Tokyo Night')
    await result(page, 'Tokyo Night').tap()
    await expect(page.locator('.desktop-layer')).toBeHidden()
    await button(page, 'Waffle OS menu').tap()
    await item(page, 'Lock screen').tap()
    await page.locator('.lock-clock').tap()
    await button(page, 'Unlock').tap()
    await expect(task(page, 'Settings')).toHaveAttribute('aria-current', 'true')
  })

  test('wide touch screens keep full-size workspace and menu targets', async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 768 })
    await expect(button(page, 'Desktop 2')).toBeVisible()
    await expectTouchTargets(
      button(page, 'Waffle OS menu'),
      button(page, 'All workspaces'),
      button(page, 'Desktop 2'),
      task(page, 'Command bar'),
    )
    await button(page, 'Desktop 2').tap()
    await expect(button(page, 'Desktop 2')).toHaveAttribute('aria-current', 'true')
    await expectClockAtRight(page)
    await button(page, 'Waffle OS menu').tap()
    await expectTouchTargets(item(page, 'Themes'), item(page, 'Lock screen'))
  })
})

test('context actions stay open on release, fit the viewport and release focus on Escape', async ({
  page,
}) => {
  const term = task(page, 'Terminal')
  await term.click({ button: 'right' })
  const actions = page.getByRole('menu', { name: 'Terminal' })
  await expect(actions).toBeVisible()
  await expect(commandSearch(page)).toHaveCount(0)
  const bounds = await rect(actions)
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(page.viewportSize()!.height)
  await page.keyboard.press('ArrowDown')
  await expect(actions.getByRole('menuitem', { name: 'New terminal' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.locator('.wos-win')).toHaveCount(2)
  await page.mouse.click(10, 150, { button: 'right' })
  await expect(page.getByRole('menu', { name: 'Desktop' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('menu')).toHaveCount(0)
  await expect(terminal(page.locator('.wos-win.is-focused'))).toBeFocused()
})

test('minimizing the other tile keeps typing in the focused terminal', async ({ page }) => {
  await task(page, 'Settings').click()
  await pick(page, 'Tiling', 'Tiling')
  await task(page, 'Terminal').click()
  await expect(terminal(page)).toBeFocused()
  const settings = page.locator('.wos-win[data-app-id="Settings"]')
  await settings.getByRole('button', { name: 'Minimize' }).click()
  await expect(settings).toBeHidden()
  await expect(task(page, 'Terminal')).toHaveAttribute('aria-current', 'true')
  await page.keyboard.type('draft')
  await expect(promptLine(page)).toContainText('draft')
})

test('Escape from keyboard search restores the focused Files filter', async ({ page }) => {
  await task(page, 'Files').click()
  await button(page, 'Search folder').click()
  const filter = page.getByRole('searchbox', { name: 'Filter this folder' })
  await filter.fill('rea')
  const shortcut = await task(page, 'Command bar').getAttribute('aria-keyshortcuts')
  await filter.press(shortcut === 'Meta+P' ? 'Meta+p' : 'Alt+Shift+k')
  await expect(commandSearch(page)).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(commandSearch(page)).toHaveCount(0)
  await page.keyboard.type('d')
  await expect(filter).toHaveValue('read')
})
