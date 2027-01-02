import { expect, test } from '@playwright/test'
import { typeLikeAMac } from '../mac-keyboard'

test.describe('phone', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } })

  test('app overview replaces the open launcher and leaves the lock alone', async ({ page }) => {
    await typeLikeAMac(page.context())
    await page.goto('/')
    const trigger = page.getByRole('button', { name: 'Waffle OS menu' })
    const menu = page.getByRole('menu', { name: 'Waffle OS menu' })
    const cards = page.getByRole('group', { name: 'Open windows' })
    const front = cards.getByRole('button', { name: 'Terminal', exact: true })
    const commands = page.getByRole('button', { name: 'Command bar', exact: true })
    await trigger.tap()
    await expect(menu).toBeVisible()
    await page.keyboard.press('Alt+Shift+KeyO')
    await expect(menu).toHaveCount(0)
    await expect(front).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(cards).toBeHidden()

    await commands.tap()
    const search = page.getByRole('combobox', { name: 'Search commands' })
    await expect(search).toBeFocused()
    await page.keyboard.press('Alt+Shift+KeyO')
    await expect(search).toHaveCount(0)
    await expect(front).toBeFocused()
    await front.tap()
    await expect(cards).toBeHidden()

    await trigger.tap()
    await menu.getByRole('menuitem', { name: 'Lock screen' }).tap()
    const lock = page.getByRole('dialog', { name: 'Locked' })
    await expect(lock).toBeFocused()
    await page.keyboard.press('Alt+Shift+KeyO')
    await expect(lock).toBeFocused()
    await expect(cards).toBeHidden()
    await page.locator('.lock-clock').tap()
    await page.getByRole('button', { name: 'Unlock' }).tap()
    await expect(trigger).toBeVisible()
    await expect(cards).toBeHidden()
  })
})

test('workspace controls keep focus when another desktop is added or removed', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'All workspaces' }).click()
  const overview = page.getByRole('dialog', { name: 'Workspaces' })
  const desktop = overview.getByRole('button', { name: 'Open Desktop 1' })
  await desktop.focus()

  // Activate the other controls without moving focus to them.
  await overview.getByRole('button', { name: 'New workspace' }).dispatchEvent('click')
  const remove = overview.getByRole('button', { name: 'Remove Desktop 4' })
  await expect(remove).toBeVisible()
  await expect(desktop).toBeFocused()
  await remove.dispatchEvent('click')
  await expect(remove).toHaveCount(0)
  await expect(desktop).toBeFocused()
})

function delayRelease() {
  // Leave the browser's native click in place while pointerup waits a frame.
  window.addEventListener(
    'pointerup',
    (up) => {
      const handle = up.target!
      handle.dispatchEvent(new PointerEvent('lostpointercapture', up))
      up.stopImmediatePropagation()
      requestAnimationFrame(() => handle.dispatchEvent(new PointerEvent('pointerup', up)))
    },
    { capture: true, once: true },
  )
}

test('a click before pointerup leaves the workspace drop intact', async ({ page }) => {
  await page.goto('/')
  const taskbar = page.getByRole('navigation', { name: 'Taskbar' })
  await taskbar.getByRole('button', { name: 'Settings' }).click()
  await taskbar.getByRole('button', { name: 'Editor' }).click()
  await page.getByRole('button', { name: 'All workspaces' }).click()
  const overview = page.getByRole('dialog', { name: 'Workspaces' })
  const editor = overview.getByRole('button', { name: 'Editor', exact: true })
  await page.evaluate(delayRelease)
  await editor.dragTo(overview.getByRole('button', { name: 'Open Desktop 2' }))

  const clients = overview.locator('.space-clients')
  await expect(clients.nth(1).getByRole('button')).toHaveText(['Editor'])
  await expect(clients.first().getByRole('button')).toHaveText(['Terminal', 'Settings'])
  await editor.click()
  await expect(overview).toBeHidden()
  await expect(page.getByRole('button', { name: 'Desktop 2', exact: true })).toHaveAttribute(
    'aria-current',
    'true',
  )
})
