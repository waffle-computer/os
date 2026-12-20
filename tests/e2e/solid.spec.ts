import { expect } from '@playwright/test'
import { build } from 'vite'
import { LayoutMode } from '../../src/wm'
import { command } from './console'
import { FIRST_TERMINAL, focusWindow, openDesktop, openTerminalWindow, setLayout } from './desktop'
import { runLiveReplacement } from './live-replacement'
import { snapshot } from './phone'
import { shellOptions } from './shell-options'
import { ready, test } from './workspace'

let builtConsumer: Promise<string> | undefined

function consumer(): Promise<string> {
  return (builtConsumer ??= buildConsumer())
}

async function buildConsumer(): Promise<string> {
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

test('stock and Solid trade the live Bash and Wayland presentation without restarting either', async ({
  page,
}) => {
  test.setTimeout(180_000)
  const errors: Error[] = []
  page.on('pageerror', (error) => errors.push(error))
  await page.setViewportSize({ width: 1600, height: 1100 })
  await shellOptions(
    page,
    await consumer(),
    '{ present: (...args) => solidShell.present(...args, true) }',
  )
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const lifetime = page.getByLabel('View lifetimes')
  const updates = page.getByLabel('Solid updates')
  let step = 0
  await runLiveReplacement(page, async (advance) => {
    const toSolid = step === 0
    const clients = (await snapshot(page)).windowIds
    expect(clients).toHaveLength(3)
    const old = await button(toSolid ? '+ Term' : 'Open terminal').elementHandle()
    await expect(lifetime).toHaveText(`${step + 1}/${step}`)
    await button(toSolid ? 'Unmount stock' : 'Unmount Solid').click()
    step++
    await expect(lifetime).toHaveText(`${step}/${step}`)
    await expect(page.getByRole('status')).toHaveCount(0)
    expect(await old!.evaluate((node) => node.isConnected)).toBe(false)
    const last = await updates.innerText()
    await old!.dispatchEvent('click')
    await page.keyboard.type('discard')
    await advance()
    expect(await updates.innerText()).toBe(last)
    expect((await snapshot(page)).windowIds).toEqual(clients)
    await button(toSolid ? 'Mount Solid' : 'Mount stock').click()
    await expect(lifetime).toHaveText(`${step + 1}/${step}`)
    const bar = page.getByRole('toolbar', { name: toSolid ? 'Solid desktop' : 'Desktop' })
    const title = bar.getByText('Terminal 2', { exact: true }).filter({ visible: true })
    await expect(title).toBeVisible()
    await old!.dispatchEvent('click')
    expect((await snapshot(page)).windowIds).toEqual(clients)
    await expect(title).toBeVisible()
  })
  await expect(lifetime).toHaveText('3/2')
  await button('Unmount stock').click()
  await expect(lifetime).toHaveText('3/3')
  await expect(page.getByRole('toolbar')).toHaveCount(0)
  expect(errors).toEqual([])
})
