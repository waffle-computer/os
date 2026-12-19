import { expect, type Page } from '@playwright/test'
import { LiveConfirm, NOTICE } from '../../src/ui/recovery'
import { command, submit } from './console'
import { FIRST_TERMINAL, focusWindow, openDesktop, windowFrame } from './desktop'
import { queueTerminals } from './early'
import { confirmBar, screen, test } from './workspace'

/** Terminal 1 in use, and more terminals that open or are refused when the test says so. */
async function setup(page: Page) {
  const desktop = await openDesktop(page)
  const terminals = await queueTerminals(page)
  const open = async (id: string) => {
    await page.keyboard.press('Alt+Shift+Enter')
    await expect(windowFrame(page, id)).toBeVisible()
    await focusWindow(page, desktop, FIRST_TERMINAL)
  }
  return { open, terminals, bar: confirmBar(page, NOTICE) }
}

test('a terminal that cannot open says why in the bar, and the window in use keeps the keyboard', async ({
  page,
}) => {
  const { open, terminals, bar } = await setup(page)

  await open('terminal-2')
  await page.keyboard.type('echo $((4')
  await terminals.refuse(0, 'Too many terminals')
  await expect(bar).toContainText('Terminal 2 could not open. Too many terminals.')
  await expect(windowFrame(page, 'terminal-2')).toHaveCount(0)
  await expect(page.locator('#console')).toBeHidden()
  await page.keyboard.type('2))')
  await page.keyboard.press('Enter')
  await expect.poll(() => screen(page)).toContain('~ $ echo $((42))\n42\n')

  await bar.getByRole('button', { name: 'Dismiss' }).click()
  await expect(bar).toBeHidden()
  await command(page, 'echo back', 'back')

  // The session can refuse one without a reason.
  await open('terminal-3')
  await terminals.refuse(1)
  await expect(bar).toContainText('Terminal 3 could not open.')
})

test('a terminal refused while a confirmation is waiting is reported once that has its answer', async ({
  page,
}) => {
  const { open, terminals, bar } = await setup(page)
  await open('terminal-2')
  await submit(page, 'reset')
  const reset = confirmBar(page, LiveConfirm.Reset)
  await expect(reset).toBeVisible()

  await terminals.refuse(0, 'Too many terminals')
  await expect(windowFrame(page, 'terminal-2')).toHaveCount(0)
  await expect(reset).toBeVisible()
  await reset.locator('[data-action="cancel"]').click()
  await expect(bar).toContainText('Terminal 2 could not open. Too many terminals.')
  await expect.poll(() => screen(page)).toMatch(/~ \$$/)
  await command(page, 'echo back', 'back')
})
