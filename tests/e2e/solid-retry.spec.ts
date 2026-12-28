import { expect, type Page } from '@playwright/test'
import type { ShellHost, DesktopParts, ShellSlots, ShellWm } from '../../src/ui'
import type { DesktopPresentation } from '../../src/ui/shell/ui'
import { LayoutMode } from '../../src/wm'
import { command, shellPid } from './console'
import { FIRST_TERMINAL, loadDesktopModule, windowFrame } from './desktop'
import { closeButton, task, taskbar } from './desktop-controls'
import { navigate } from './navigation'
import { shellOptions } from './shell-options'
import { ready, sessionState, test, WorkspaceProfile } from './workspace'

test.use({ workspaceProfile: WorkspaceProfile.Cold, viewport: { width: 1600, height: 1100 } })

const FAILURE = 'Settings frame interrupted'
const SECOND_TERMINAL = 'terminal-2'

interface Probe {
  replace(): void
  mounted(): string[]
}

/** Wrap the built Solid presentation. Leave reporting and Retry entirely to the page. */
function interruptSettings(original: DesktopPresentation, message: string) {
  let armed = false
  let wm: ShellWm
  function parts(manager: ShellWm, main: HTMLElement) {
    wm = manager
    const controls = original.parts(wm, main)
    const frame: DesktopParts['frame'] = (ctx) => {
      if (!armed || ctx.window.appId !== 'Settings') return controls.frame!(ctx)
      armed = false
      throw new Error(message)
    }
    return { ...controls, frame }
  }

  function present(
    host: ShellHost<DesktopParts>,
    slots: ShellSlots,
    controls: DesktopParts,
    signal: AbortSignal,
  ) {
    const first = host.attach(slots, controls)
    const { views } = wm
    const ids = new Set<string>()
    views.onMountChange((id) => ids.add(id), signal)
    const probe: Probe = {
      replace() {
        first.dispose()
        host.attach(slots, controls)
        armed = true
      },
      mounted: () => Array.from(ids).filter((id) => views.mountOf(id)),
    }
    Object.assign(slots.status, { probe })
  }

  return { presentation: { ...original, parts }, present }
}

async function focusApp(page: Page, name: string) {
  await task(page, name).click()
  const frame = page.locator(`.wos-app-window[data-app-id="${name}"]`)
  await expect(frame).toHaveClass(/is-focused/)
  await expect(frame.locator('.desktop-client')).toBeFocused()
  return frame
}

async function selectEmptyDesktop(page: Page) {
  await page.getByRole('button', { name: 'All workspaces' }).click()
  const overview = page.getByRole('dialog', { name: 'Workspaces' })
  await overview.getByRole('button', { name: 'New workspace' }).click()
  await overview.getByRole('button', { name: 'Open Desktop 4' }).click()
  const empty = page.getByRole('button', { name: 'Desktop 4', exact: true })
  await expect(empty).toHaveAttribute('aria-current', 'true')
  await expect(page.locator('.wos-win:visible')).toHaveCount(0)
  return empty
}

test('Retry desktop keeps both Bash sessions through a Solid view swap and a failed app mount', async ({
  page,
}) => {
  test.setTimeout(180_000)
  await shellOptions(
    page,
    '',
    (presentation) =>
      `(${interruptSettings.toString()})(${presentation}, ${JSON.stringify(FAILURE)})`,
  )
  await navigate(page, '/')
  await ready(page)
  const desktop = await loadDesktopModule(page)
  const boot = (await sessionState(page)).bootId
  expect(boot).toBeDefined()
  const probe = await page
    .getByRole('status')
    .evaluateHandle((node) => (node as HTMLElement & { probe: Probe }).probe)
  const mounted = () => probe.evaluate((p) => p.mounted())
  const shells = [FIRST_TERMINAL, SECOND_TERMINAL]
  const first = await shellPid(page)
  await command(page, 'held=first')
  await task(page, 'Terminal').click({ modifiers: ['Shift'] })
  const secondWindow = windowFrame(page, SECOND_TERMINAL)
  await expect(secondWindow).toHaveClass(/is-focused/)
  // Ghostty and the early typing field can coexist until the terminal opens.
  await ready(page)
  await expect(secondWindow.locator('textarea')).toBeFocused()
  const second = await shellPid(page)
  expect(second).not.toBe(first)
  await command(page, 'held=second')

  await focusApp(page, 'Files')
  await focusApp(page, 'Settings')
  await expect(page.locator('.wos-app-window')).toHaveCount(2)
  const empty = await selectEmptyDesktop(page)
  expect(await mounted()).toHaveLength(4)
  await probe.evaluate((p) => p.replace())
  await expect(empty).toHaveAttribute('aria-current', 'true')
  await expect(page.locator('.wos-win:visible, .desktop-client')).toHaveCount(0)
  expect(await mounted()).toEqual(shells)
  await page.getByRole('button', { name: 'Desktop 1', exact: true }).click()
  await expect(page.locator('.wos-terminal-window:visible')).toHaveCount(2)

  await focusApp(page, 'Files')
  await task(page, 'Settings').click()
  const panic = page.locator('body > #panic[role="alert"]')
  await expect(panic).toContainText(FAILURE)
  const retry = panic.getByRole('button', { name: 'Retry desktop', exact: true })
  await expect(retry).toBeFocused()
  await expect(page.locator('#desktop-stage')).toHaveJSProperty('inert', true)
  await expect(page.locator('.desktop-controls, .desktop-layer, .desktop-client')).toHaveCount(0)
  expect(await mounted()).toEqual(shells)
  await page.keyboard.type('discard')
  await retry.click()
  await ready(page)
  await expect(page.locator('#panic')).toBeHidden()
  await expect(taskbar(page)).toHaveCount(1)
  expect((await sessionState(page)).bootId).toBe(boot)

  const files = await focusApp(page, 'Files')
  const settings = await focusApp(page, 'Settings')
  await page.keyboard.press('Alt+Shift+KeyQ')
  await expect(settings).toHaveCount(0)
  await expect(files.locator('.desktop-client')).toBeFocused()
  await closeButton(files).click()
  await expect(files).toHaveCount(0)
  expect(await mounted()).toEqual(shells)
  await expect(secondWindow.locator('textarea')).toBeFocused()
  await command(page, 'echo "$held:$$"', `second:${second}`)
  await task(page, 'Terminal').click()
  await expect(windowFrame(page, FIRST_TERMINAL).locator('textarea')).toBeFocused()
  await command(page, 'echo "$held:$$"', `first:${first}`)
  await page.keyboard.press('Alt+Shift+Space')
  expect(await desktop.evaluate((d) => d.desktopSnapshot())).toMatchObject({
    layout: LayoutMode.Scrolling,
    windowIds: shells,
  })
  expect(await page.pageErrors()).toEqual([])
})
