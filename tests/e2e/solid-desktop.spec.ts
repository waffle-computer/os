import { expect, type Page } from '@playwright/test'
import { LayoutMode, ShellMode } from '../../src/wm'
import { command, runShellCapture, shellPid } from './console'
import { FIRST_TERMINAL, loadDesktopModule, windowFrame } from './desktop'
import { queueTerminals } from './early'
import { navigate } from './navigation'
import { halted, ready, screen, test, WorkspaceProfile } from './workspace'

test.use({ workspaceProfile: WorkspaceProfile.Cold, viewport: { width: 1360, height: 900 } })
test.describe.configure({ timeout: 180_000 })

function task(page: Page, name: string) {
  return page
    .getByRole('navigation', { name: 'Taskbar' })
    .getByRole('button', { name, exact: true })
}

async function boot(page: Page) {
  await navigate(page, '/')
  await ready(page)
  const desktop = await loadDesktopModule(page)
  expect(await desktop.evaluate((d) => d.desktopSnapshot())).toMatchObject({
    shell: ShellMode.Desktop,
    layout: LayoutMode.Floating,
    focusedId: FIRST_TERMINAL,
    windowIds: [FIRST_TERMINAL],
    consoleInFront: false,
  })
  await expect(page.locator('main.waffle-desktop > #desktop-stage > .wos-wm')).toHaveCount(1)
  await expect(
    page.locator('.wos-top-bar, .wos-launcher, .fixture-terminal, .fixture-editor'),
  ).toHaveCount(0)
  await expect(task(page, 'Terminal')).toHaveAttribute('aria-current', 'true')
  await expect(task(page, 'Editor')).toHaveCount(0)
  return desktop
}

test('a new terminal is blank until the guest supplies bytes and lock preserves the shell', async ({
  page,
}) => {
  const desktop = await boot(page)
  const first = await shellPid(page)
  const requests = await queueTerminals(page)
  await task(page, 'Terminal').click({ modifiers: ['Shift'] })
  await expect.poll(requests.asked).toBe(1)
  const second = windowFrame(page, 'terminal-2')
  await expect(second).toBeVisible()
  await expect(page.getByRole('status')).toContainText('Starting shell')
  expect(await screen(page)).toBe('')
  await requests.open(0)
  await ready(page)
  const pid = await shellPid(page)
  expect(pid).not.toBe(first)

  await page.getByRole('button', { name: 'Waffle OS menu' }).click()
  await page.getByRole('button', { name: 'Lock screen', exact: true }).click()
  const locked = page.getByRole('dialog', { name: 'Locked' })
  await expect(locked).toBeVisible()
  await page.keyboard.press('Alt+Shift+Enter')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Alt+Shift+Space')
  await locked.locator('.lock-clock').click()
  await locked.getByRole('button', { name: 'Unlock' }).click()
  await expect(locked).toBeHidden()
  expect(await requests.asked()).toBe(1)
  expect(await desktop.evaluate((d) => d.desktopSnapshot().layout)).toBe(LayoutMode.Floating)
  expect(await shellPid(page)).toBe(pid)
  await second.getByRole('button', { name: 'Close window' }).click()
  await expect(second).toHaveCount(0)
  expect(await shellPid(page)).toBe(first)
})

test('Files and command search read the same guest home across a save and reload', async ({
  page,
}) => {
  await boot(page)
  const pid = await shellPid(page)
  const name = 'bash-' + crypto.randomUUID() + '.txt'
  const value = crypto.randomUUID()
  const result = await runShellCapture(page, 'printf %s ' + value + ' > ' + name)
  expect(result.code).toBe(0)
  await task(page, 'Files').click()
  const files = page.locator('.wos-app-window[data-app-id="Files"]')
  await expect(files).toHaveClass(/is-focused/)
  await files.getByRole('button', { name, exact: true }).click()
  await expect(files.locator('.wf-preview pre')).toHaveText(value)
  await files.getByRole('button', { name: 'Close window' }).click()
  await expect(files).toHaveCount(0)
  expect(await shellPid(page)).toBe(pid)
  await command(page, 'save', 'Synced /home/user to OPFS')
  await page.reload()
  await ready(page)
  expect(await runShellCapture(page, 'cat ' + name)).toMatchObject({ code: 0, stdout: value })
  await task(page, 'Command bar').click()
  await expect(page.getByRole('option', { name: 'Editor', exact: true })).toHaveCount(0)
  await page.getByRole('combobox', { name: 'Search commands' }).fill(name)
  await page.getByRole('option', { name, exact: true }).click()
  await expect(files.locator('.wf-preview pre')).toHaveText(value)
  await task(page, 'Settings').click()
  await expect(page.locator('.wos-app-window[data-app-id="Settings"]')).toHaveClass(/is-focused/)
  await page.getByRole('button', { name: 'Waffle OS menu' }).click()
  await page.getByRole('button', { name: 'Power off', exact: true }).click()
  await halted(page)
  await expect(page.locator('.desktop-strip, .desktop-layer, .wos-win')).toHaveCount(0)
  await expect(page.locator('#console')).toBeVisible()
})
