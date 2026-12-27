import { expect, test } from '@playwright/test'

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
