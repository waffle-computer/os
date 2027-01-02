import { expect, type Page } from '@playwright/test'
import type { ShellWm } from '../../src/ui'
import { WindowKind, WmCommandKind as Op } from '../../src/wm'
import { openDesktop } from './desktop'
import { centre } from './phone'
import { shellOptions } from './shell-options'
import { test, WorkspaceProfile } from './workspace'

test.use({ workspaceProfile: WorkspaceProfile.Cold })

/** Use the real desktop and control when the compositor replaces a mount between frames. */
async function openGuest(page: Page) {
  await shellOptions(
    page,
    '',
    (presentation) => `{
    presentation: {
      ...${presentation},
      parts(wm, main) {
        main.testWindows = wm
        return ${presentation}.parts(wm, main)
      }
    }
  }`,
  )
  await openDesktop(page)
  const add = {
    kind: Op.AddWindow,
    windowKind: WindowKind.Wayland,
    id: 'remapped',
    title: 'Forecast',
    committed: { width: 320, height: 240 },
    focus: false,
  } as const
  return page.locator('main.waffle-desktop').evaluateHandle(
    (main, { add, remove }) => {
      const { testWindows: wm } = main as HTMLElement & { testWindows: ShellWm }
      const { engine, views } = wm
      const mount = document.createElement('div')
      const map = () => {
        views.registerMount(add.id, mount)
        engine.run([add])
        engine.frame.flush()
      }
      map()
      return {
        replace() {
          const key = views.mountKey(add.id)
          engine.run([{ kind: remove, id: add.id }])
          views.unregisterMount(add.id, mount)
          map()
          return key !== views.mountKey(add.id) && Boolean(views.registered(add.id, mount))
        },
        dispose: () => wm.removeWindow(add.id, mount),
      }
    },
    { add, remove: Op.RemoveWindow },
  )
}

test('a workspace drag cannot move a remapped Wayland window with the same id and element', async ({
  page,
}) => {
  const guest = await openGuest(page)
  try {
    await page.getByRole('button', { name: 'All workspaces' }).click()
    const overview = page.getByRole('dialog', { name: 'Workspaces' })
    const source = overview.locator('.space').first()
    const destination = overview.locator('.space').nth(1)
    const grip = source.getByRole('button', { name: 'Forecast', exact: true })
    const preview = destination.getByRole('button', { name: 'Open Desktop 2' })
    const to = await centre(preview)
    await grip.hover()
    await page.mouse.down()
    await page.mouse.move(to.x, to.y, { steps: 8 })
    await expect(destination).toHaveAttribute('data-drop', 'true')
    expect(await guest.evaluate((client) => client.replace())).toBe(true)
    // Solid retains the held button because the window id did not change.
    await expect(grip).toHaveAttribute('data-held', 'true')
    await page.mouse.up()
    await expect(destination).not.toHaveAttribute('data-drop')
    await expect(grip).toBeVisible()

    await grip.dragTo(preview)
    await expect(destination.getByRole('button', { name: 'Forecast', exact: true })).toBeVisible()
  } finally {
    await guest.evaluate((client) => client.dispose())
    await guest.dispose()
  }
})
