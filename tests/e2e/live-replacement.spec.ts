import { expect } from '@playwright/test'
import { Phase } from '../../src/session/state'
import { ShellMode } from '../../src/shell-mode'
import { navigate } from './navigation'
import { runLiveReplacement } from './live-replacement'
import { promptConsumer, shellConsumer, switchPrompts } from './prompt-consumer'
import {
  current,
  mirrorReady,
  open,
  ready,
  screen,
  test,
  workspaceAcquisitionState,
} from './workspace'
import { command, submit } from './console'
import { FIRST_TERMINAL, openDesktop, windowFrame } from './desktop'
import { openWithoutTerminal } from './early'

test.use({ viewport: { width: 1600, height: 1100 } })

test('Bash and a Wayland guest advance while the prompt view is detached', async ({ page }) => {
  test.setTimeout(180_000)
  await promptConsumer(page)
  const status = page.getByRole('status')
  const views = ['Custom', 'Stock']
  await runLiveReplacement(page, async (advance) => {
    const next = views.shift()!
    await switchPrompts(page, 'Detach')
    await expect(status).toBeEmpty()
    await advance()
    await expect(status).toBeEmpty()
    await switchPrompts(page, next)
    await expect(status).toHaveText(next === 'Custom' ? /^Custom · Ready/ : /^Ready/)
  })
  expect(views).toHaveLength(0)
})

test('Bash and Wayland keep their owners through two complete shell replacements', async ({
  page,
}) => {
  test.setTimeout(180_000)
  await shellConsumer(page)
  const next = ['Custom', 'Stock']
  await runLiveReplacement(page, async (advance) => {
    const name = next.shift()!
    const row = await page.locator('#keys').elementHandle()
    const status = await page.getByRole('status').elementHandle()
    await page
      .getByRole('button', { name: name === 'Custom' ? 'Detach shell' : 'Dispose shell' })
      .click()
    await expect(page.getByRole('status')).toBeEmpty()
    await expect(page.locator('#desktop-stage')).toHaveJSProperty('inert', true)
    await expect(page.locator('#keys button')).toHaveCount(0)
    await page.keyboard.type('discard')
    await advance()
    await page.getByRole('button', { name: name + ' shell' }).click()
    await expect(page.getByRole('status')).toHaveText(
      name === 'Custom' ? /^Custom · Ready/ : /^Ready/,
    )
    await expect(page.locator('strong[data-client]')).toHaveCount(name === 'Custom' ? 3 : 0)
    const bar = page.getByRole('toolbar', { name: name === 'Custom' ? 'Workspace' : 'Desktop' })
    const title = bar.getByText('Terminal 2', { exact: true }).filter({ visible: true })
    await expect(title).toBeVisible()
    expect(await row!.evaluate((old) => !old.isConnected && !old.childElementCount)).toBe(true)
    expect(await status!.evaluate((old) => !old.isConnected && !old.textContent)).toBe(true)
    await expect(page.locator('#keys[data-wos-touch]')).toHaveCount(1)
    await expect(page.locator('#keys button')).toHaveCount(0)
    await expect(windowFrame(page, 'terminal-2').locator('textarea')).toBeFocused()
  })
  expect(next).toHaveLength(0)
})

test('failed reattachment leaves one working shell and preserves outside typing', async ({
  page,
}) => {
  await shellConsumer(page)
  await openDesktop(page)
  const session = await current(page)
  const boot = await session.evaluate((s) => s.state.bootId)
  await page.getByRole('button', { name: 'Duplicate shell' }).click()
  await expect(page.getByLabel('Host outcome')).toContainText('already presented')
  await submit(page, 'reset')
  await expect(page.getByRole('alertdialog')).toBeVisible()
  await page.evaluate(() => {
    const field = document.createElement('input')
    field.setAttribute('aria-label', 'Outside')
    document.body.append(field)
    field.focus()
  })
  await page.getByRole('button', { name: 'Detach shell' }).click()
  await expect.poll(() => screen(page)).toContain('Reset cancelled.')
  await page.getByRole('button', { name: 'Fail setup' }).click()
  await expect(page.getByLabel('Host outcome')).toContainText('Declined setup')
  await expect(page.locator('#keys button')).toHaveCount(0)
  await expect(page.locator('strong[data-client]')).toHaveCount(0)
  await page.getByRole('button', { name: 'Stock shell' }).click()
  await ready(page)
  await page.keyboard.type('outside')
  await expect(page.getByLabel('Outside')).toHaveValue('outside')
  await windowFrame(page, FIRST_TERMINAL).locator('.wos-win-title').click()
  await command(page, 'echo back', 'back')
  expect(await session.evaluate((s) => s.state.bootId)).toBe(boot)
})

test('early typing survives reattachment while the console opens, with one startup and shutdown', async ({
  page,
}) => {
  await shellConsumer(page)
  const held = await openWithoutTerminal(page)
  try {
    await page.keyboard.type('echo early')
    await page.getByRole('button', { name: 'Detach shell' }).click()
    await page.keyboard.type('discard')
    await page.getByRole('button', { name: 'Custom shell' }).click()
    await page.keyboard.press('Enter')
    await page.getByRole('button', { name: 'Start twice' }).click()
    await expect(page.getByLabel('Host outcome')).toHaveText('Joined startup')
  } finally {
    held.release()
  }
  await ready(page)
  await expect.poll(() => screen(page)).toContain('echo early\nearly\n\n~ ❯')
  const session = await current(page)
  await page.getByRole('button', { name: 'Shut down' }).click()
  await expect(page.getByText('Host stopped')).toBeVisible({ timeout: 60000 })
  expect(await session.evaluate((s) => s.state.phase)).toBe(Phase.Closed)
  await expect(page.locator('.wos-wm, #keys button, #terminal textarea')).toHaveCount(0)
})

test('Console mode resumes the original shell without replaying boot', async ({ page }) => {
  await shellConsumer(page, ShellMode.Console)
  await open(page)
  const field = page.locator('#terminal textarea')
  const original = await field.elementHandle()
  const session = await current(page)
  const boot = await session.evaluate((s) => s.state.bootId)
  expect(boot).toBeDefined()
  await command(page, 'held=$$')
  await submit(page, 'reset')
  await expect(page.getByRole('alertdialog')).toBeVisible()
  await page.getByRole('button', { name: 'Dispose shell' }).click()
  await expect(page.getByRole('status')).toBeEmpty()
  await expect.poll(() => screen(page)).toContain('Reset cancelled.')
  const editor = page.getByLabel('Notebook')
  await editor.focus()
  await page.getByRole('button', { name: 'Custom shell' }).click()
  await ready(page)
  await page.keyboard.type('outside')
  await expect(editor).toHaveValue('outside')
  await page.getByRole('button', { name: 'Type here' }).click()
  await expect(field).toBeFocused()
  expect(await original.evaluate((node) => node === document.activeElement)).toBe(true)
  await command(page, '[ "$held" = "$$" ] && echo same', 'same')
  expect(await session.evaluate((s) => s.state.bootId)).toBe(boot)
  await expect(page.locator('.wos-wm')).toHaveCount(0)
})

test('a detached follower takes over once and resumes the shell it already started', async ({
  page,
}) => {
  test.setTimeout(180_000)
  await open(page)
  const other = await page.context().newPage()
  await shellConsumer(other)
  await navigate(other, '/')
  await mirrorReady(other)
  const session = await current(other)
  expect(await session.evaluate((s) => s.state.phase)).toBe(Phase.Following)
  await other.getByRole('button', { name: 'Detach shell' }).click()
  await page.close()
  // The previous leader's prompt is visible until the detached follower starts its own boot.
  await expect
    .poll(() => session.evaluate((s) => s.state.phase), { timeout: 60_000 })
    .toBe(Phase.Ready)
  await expect.poll(() => screen(other), { timeout: 60_000 }).toMatch(/~ ❯$/)
  const first = await session.evaluate((s) => s.state.bootId)
  expect(first).toBeDefined()
  await expect(other.getByRole('status')).toBeEmpty()
  await other.getByRole('button', { name: 'Custom shell' }).click()
  await ready(other)
  await expect(other.locator('strong[data-client]')).toHaveCount(1)
  await command(other, 'echo inherited', 'inherited')
  expect(await session.evaluate((s) => s.state.bootId)).toBe(first)
})

test('automatic first shell admission leaves an outside editor focused', async ({ page }) => {
  await shellConsumer(page)
  const held = await openWithoutTerminal(page)
  const editor = page.getByLabel('Host editor')
  try {
    await page.evaluate(() => {
      const field = document.createElement('input')
      field.setAttribute('aria-label', 'Host editor')
      document.body.append(field)
      field.focus()
    })
    await expect(editor).toBeFocused()
  } finally {
    held.release()
  }
  await ready(page)
  await expect(editor).toBeFocused()
  await page.keyboard.type('host')
  await expect(editor).toHaveValue('host')
  await windowFrame(page, FIRST_TERMINAL).locator('.wos-win-title').click()
  await command(page, 'echo inside', 'inside')
})

test('accepted input crosses a detached first boot without a second input path', async ({
  page,
}) => {
  test.setTimeout(120_000)
  await shellConsumer(page)
  const held = await openWithoutTerminal(page)
  try {
    await page.keyboard.type('echo accepted')
    await page.keyboard.press('Enter')
    await page.getByRole('button', { name: 'Detach shell' }).click()
  } finally {
    held.release()
  }
  await expect
    .poll(() => screen(page), { timeout: 60_000 })
    .toContain('echo accepted\naccepted\n\n~ ❯')
  await page.getByRole('button', { name: 'Custom shell' }).click()
  await ready(page)
  await expect(page.locator('strong[data-client]')).toHaveCount(1)
  expect((await screen(page)).match(/^accepted$/gm)).toHaveLength(1)
  await command(page, 'echo after', 'after')
})

test('shutdown while loading the console releases its late view without acquiring a workspace', async ({
  page,
}) => {
  await shellConsumer(page)
  const held = await openWithoutTerminal(page)
  try {
    await page.getByRole('button', { name: 'Shut down' }).click()
    await expect(page.locator('#keys button')).toHaveCount(0)
  } finally {
    held.release()
  }
  await expect(page.getByText('Host stopped')).toBeVisible()
  await expect(page.locator('#terminal > *, .wos-wm')).toHaveCount(0)
  await expect(page.locator('#panic')).toBeHidden()
  const workspaceState = await workspaceAcquisitionState(page)
  expect(workspaceState).toEqual({
    heldLocks: 0,
    pendingLocks: 0,
    attached: false,
    phase: workspaceState.phase === null ? null : Phase.Closed,
    bootId: 0,
  })
})
