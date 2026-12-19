import { expect } from '@playwright/test'
import { build } from 'vite'
import { LayoutMode } from '../../src/wm'
import { command } from './console'
import { FIRST_TERMINAL, focusWindow, openDesktop, openTerminalWindow, setLayout } from './desktop'
import { shellOptions } from './shell-options'
import { ready, test } from './workspace'

async function consumer() {
  const entry = 'tests/consumers/solid.ts'
  const output = await build({
    configFile: false,
    logLevel: 'error',
    build: { write: false, lib: { entry, formats: ['iife'], name: 'solidShell' } },
  })
  const result = Array.isArray(output) ? output[0] : output
  if (!result || !('output' in result)) throw new Error('Missing Solid consumer')
  return result.output[0].code
}

test('Solid follows focus and remounts on the same running Bash session', async ({ page }) => {
  test.setTimeout(180_000)
  const errors: Error[] = []
  page.on('pageerror', (error) => errors.push(error))
  await shellOptions(page, await consumer(), '{ present: solidShell.present }')
  const desktop = await openDesktop(page)
  const bar = page.getByRole('toolbar', { name: 'Solid desktop' })
  const title = bar.getByRole('strong')
  const action = bar.getByRole('button', { name: 'Open terminal' })
  const updates = page.getByLabel('Solid updates')
  const snapshot = () => desktop.evaluate((d) => d.desktopSnapshot())
  await expect(title).toHaveText('Terminal 1')
  await command(page, 'held=original')
  await setLayout(page, desktop, LayoutMode.Tiling)
  const original = await title.elementHandle()
  const stale = await action.elementHandle()
  await page.keyboard.press('Alt+Shift+Enter')
  await expect(title).toHaveText('Terminal 2')
  const before = await updates.innerText()
  await focusWindow(page, desktop, FIRST_TERMINAL)
  await expect(title).toHaveText('Terminal 1')
  await expect(updates).not.toHaveText(before)
  expect(await title.evaluate((node, first) => node === first, original)).toBe(true)

  await page.getByRole('button', { name: 'Unmount Solid' }).click()
  await expect(bar).toHaveCount(0)
  await expect(page.getByRole('status')).toHaveCount(0)
  const last = await updates.innerText()
  await stale!.dispatchEvent('click')
  expect(await openTerminalWindow(page, desktop)).toBe('terminal-3')
  expect((await snapshot()).focusedId).toBe('terminal-3')
  expect(await updates.innerText()).toBe(last)

  await page.getByRole('button', { name: 'Mount Solid' }).click()
  await expect(title).toBeVisible()
  await expect(title).toHaveText('Terminal 3')
  await stale!.dispatchEvent('click')
  expect((await snapshot()).windowIds).toEqual([FIRST_TERMINAL, 'terminal-2', 'terminal-3'])
  await action.click()
  await expect(title).toHaveText('Terminal 4')
  await ready(page)
  expect((await snapshot()).windowIds).toEqual([
    FIRST_TERMINAL,
    'terminal-2',
    'terminal-3',
    'terminal-4',
  ])
  await focusWindow(page, desktop, FIRST_TERMINAL)
  await expect(title).toHaveText('Terminal 1')
  await command(page, 'echo "$held"', 'original')
  expect(errors).toEqual([])
})
