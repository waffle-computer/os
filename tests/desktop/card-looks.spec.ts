import { expect, test, type Page } from '@playwright/test'

test.use({ hasTouch: true, viewport: { width: 390, height: 844 } })

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const option = (page: Page, name: string) => page.getByRole('option', { name, exact: true })

test('phone Settings and commands change the same open app picker', async ({ page }) => {
  await page.goto('/')
  await button(page, 'Settings').tap()
  await button(page, 'Desktop').tap()
  await expect(button(page, 'Stacked')).toHaveAttribute('aria-pressed', 'true')
  await expect(button(page, 'Floating')).toHaveCount(0)
  await button(page, 'Overlapping').tap()
  await expect(button(page, 'Overlapping')).toHaveAttribute('aria-pressed', 'true')

  const shortcut = await button(page, 'Command bar').getAttribute('aria-keyshortcuts')
  await button(page, 'App overview').tap()
  const picker = page.getByRole('group', { name: 'Open windows' })
  const settings = picker.getByRole('button', { name: 'Settings', exact: true })
  await expect(settings).toBeFocused()
  await page.keyboard.press(shortcut === 'Meta+P' ? 'Meta+p' : 'Alt+Shift+k')
  await expect(option(page, 'Overlapping')).toHaveAccessibleDescription('Current')
  await expect(option(page, 'Next Layout')).toHaveCount(0)
  await option(page, 'Side by side').tap()
  await expect(settings).toBeFocused()
  await expect(picker).toBeVisible()
  await settings.tap()
  await expect(button(page, 'Side by side')).toHaveAttribute('aria-pressed', 'true')

  await page.setViewportSize({ width: 1024, height: 768 })
  await expect(button(page, 'Floating')).toHaveAttribute('aria-pressed', 'true')
  await expect(button(page, 'Side by side')).toHaveCount(0)
  await button(page, 'Waffle OS menu').tap()
  await expect(page.locator('.system-menu')).toBeVisible()
  await expect(page.getByText('Open desktop', { exact: true })).toHaveCount(0)
})
