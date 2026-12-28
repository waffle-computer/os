import { expect } from '@playwright/test'
import { Phase } from '../../src/session/state'
import { ShellMode } from '../../src/shell-mode'
import { command, submit } from './console'
import { FIRST_TERMINAL, openDesktop, windowFrame } from './desktop'
import { navigate } from './navigation'
import { failFirstPresenter, promptConsumer, switchPrompts } from './prompt-consumer'
import { current, ready, screen, SESSION_MODULE, test } from './workspace'

test('a live confirmation declines on detach and a replacement can answer once', async ({
  page,
}) => {
  await promptConsumer(page)
  await openDesktop(page)
  const dialog = page.getByRole('alertdialog')
  await submit(page, 'reset')
  await expect(dialog).toBeVisible()
  const old = await dialog.getByRole('button', { name: 'Reset home' }).elementHandle()
  await switchPrompts(page, 'Detach')
  await expect(dialog).toHaveCount(0)
  await expect.poll(() => screen(page)).toMatch(/~ \$$/)
  await switchPrompts(page, 'Custom')
  await expect(page.getByRole('status')).toContainText('Custom · Ready')
  await submit(page, 'reset')
  await expect(dialog.getByLabel('Private note')).toBeVisible()
  await old!.evaluate((el) => (el as HTMLButtonElement).click())
  await dialog.getByRole('button', { name: 'Cancel' }).press('Enter')
  await expect(dialog).toBeHidden()
  await expect.poll(() => screen(page)).toMatch(/~ \$$/)
  await switchPrompts(page, 'Stock')
  await command(page, 'echo back', 'back')
})

test('an import failure survives a change of presenter and Retry loads the shell', async ({
  page,
}) => {
  await promptConsumer(page, ShellMode.Console)
  await page.route(SESSION_MODULE, (route) => route.abort())
  await navigate(page, '/')
  const dialog = page.getByRole('alertdialog')
  await expect(dialog).toBeFocused()
  const old = await dialog.getByRole('button', { name: 'Retry' }).elementHandle()
  await switchPrompts(page, 'Custom')
  await expect(dialog).toBeFocused()
  const field = dialog.getByLabel('Private note')
  await page.unroute(SESSION_MODULE)
  await old!.evaluate((el) => (el as HTMLButtonElement).click())
  await field.press('r')
  await field.press('Enter')
  await expect(field).toHaveValue('r')
  await dialog.focus()
  await page.keyboard.press('r')
  await ready(page)
  await expect(dialog).toBeHidden()
  await expect(page.locator('#terminal textarea')).toBeFocused()
  await command(page, 'echo recovered', 'recovered')
})

test('a retained Retry cannot restart a second identical failure without a boot ID', async ({
  page,
}) => {
  await promptConsumer(page, ShellMode.Console)
  await page.addInitScript(() =>
    Object.defineProperty(globalThis, 'SharedArrayBuffer', { value: undefined }),
  )
  await navigate(page, '/')
  const dialog = page.getByRole('alertdialog')
  await expect(dialog).toContainText('SharedArrayBuffer')
  await switchPrompts(page, 'Custom')
  const session = await current(page)
  const before = await session.evaluateHandle((s) => s.state)
  const retry = dialog.getByRole('button', { name: 'Retry' })
  const old = await retry.elementHandle()
  await retry.press('Enter')
  await expect
    .poll(() =>
      session.evaluate(
        (s, { first, failed }) =>
          s.state !== first && s.state.phase === failed && s.state.bootId === undefined,
        { first: before, failed: Phase.Failed },
      ),
    )
    .toBe(true)
  await expect(dialog).toBeFocused()
  const second = await session.evaluateHandle((s) => s.state)
  await old!.evaluate((el) => (el as HTMLButtonElement).click())
  expect(await session.evaluate((s, failed) => s.state === failed, second)).toBe(true)
  await expect(dialog).toBeFocused()
  const previous = await retry.elementHandle()
  await switchPrompts(page, 'Stock')
  await previous!.evaluate((el) => (el as HTMLButtonElement).click())
  expect(await session.evaluate((s, failed) => s.state === failed, second)).toBe(true)
  await expect(dialog).toBeFocused()
})

test('removing a live prompt leaves outside typing alone until a deliberate window press', async ({
  page,
}) => {
  await promptConsumer(page)
  await openDesktop(page)
  await submit(page, 'reset')
  await expect(page.getByRole('alertdialog')).toBeVisible()
  await page.evaluate(() => {
    const field = document.createElement('input')
    field.setAttribute('aria-label', 'Outside field')
    document.body.append(field)
    field.focus()
  })
  const outside = page.getByLabel('Outside field')
  await expect(outside).toBeFocused()
  await switchPrompts(page, 'Detach')
  await expect.poll(() => screen(page)).toContain('Reset cancelled.')
  await expect.poll(() => screen(page)).toMatch(/~ \$$/)
  await page.keyboard.type('outside')
  expect(await outside.inputValue()).toBe('outside')
  await expect(outside).toBeFocused()
  expect(await screen(page)).toMatch(/~ \$$/)
  await windowFrame(page, FIRST_TERMINAL).locator('.wos-win-title').click()
  await expect(windowFrame(page, FIRST_TERMINAL).locator('textarea')).toBeFocused()
  await command(page, 'echo inside', 'inside')
})

test('a throwing prompt setup releases the page for one working Enter retry', async ({ page }) => {
  await failFirstPresenter(page)
  await navigate(page, '/')
  const panic = page.locator('#panic')
  await expect(panic).toContainText('Presenter setup failed')
  const remaining = await page.evaluate(() => ({
    console: document.querySelectorAll('#terminal > *').length,
    buttons: document.querySelectorAll('#keys button').length,
    layers: document.querySelectorAll('.wos-wm').length,
    prompts: document.querySelectorAll('[role="alertdialog"]').length,
    pressPrevented: !document
      .getElementById('terminal')!
      .dispatchEvent(new MouseEvent('mousedown', { cancelable: true })),
  }))
  expect(remaining).toEqual({
    console: 0,
    buttons: 0,
    layers: 0,
    prompts: 0,
    pressPrevented: false,
  })
  await page.keyboard.press('Enter')
  await ready(page)
  await expect(panic).toBeHidden()
  await expect(page.locator('#terminal > .wos-system-log')).toHaveCount(1)
  await expect(page.locator('#keys[data-wos-touch]')).toHaveCount(1)
  await expect(page.locator('#keys button')).toHaveCount(0)
  await expect(page.locator('.wos-wm')).toHaveCount(1)
  await expect(page.locator('[role="alertdialog"]')).toHaveCount(1)
  await expect(windowFrame(page, FIRST_TERMINAL).locator('textarea')).toBeFocused()
  await command(page, 'echo retry', 'retry')
})
