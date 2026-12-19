import { expect, type Page } from '@playwright/test'
import { LiveConfirm, NOTICE } from '../../src/ui/recovery'
import { command, submit } from './console'
import {
  FIRST_TERMINAL,
  focusWindow,
  openDesktop,
  openTerminalWindow,
  windowFrame,
} from './desktop'
import { queueTerminals } from './early'
import { confirmBar, current, screen, test } from './workspace'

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
  await expect(bar).toContainText('Terminal 2 could not open.')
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

test('losing init after the port opens leaves one refusal after the window closes', async ({
  page,
}) => {
  const desktop = await openDesktop(page)
  const session = await current(page)
  const disconnect = await session.evaluateHandle((s) => {
    const host = Reflect.get(s, 'hostControl') as {
      sendOpenTty(): Promise<boolean>
      lifecycleConn: unknown
      dropClient(connection: unknown): void
    }
    // Accept the request without sending it to init, so tty-started cannot race the disconnect.
    host.sendOpenTty = () => Promise.resolve(true)
    return () => host.dropClient(host.lifecycleConn)
  })
  const id = await desktop.evaluate((d) => d.openNewTerminal())
  expect(id).toBe('terminal-2')
  await expect(windowFrame(page, id!)).toBeVisible()
  await disconnect.evaluate((drop) => drop())
  await expect(windowFrame(page, id!)).toHaveCount(0)
  const bar = confirmBar(page, NOTICE)
  await expect(bar.locator('.wos-confirm-title')).toHaveText(
    'Terminal 2 could not open. Init lifecycle channel disconnected.',
  )
  await command(page, 'echo back', 'back')
  await expect(bar).toBeVisible()
  await bar.getByRole('button', { name: 'Dismiss' }).click()
  await expect(bar).toBeHidden()
})

test('the kernel refuses a full set of terminals and closing one makes room', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'Opening every shell is expensive.')
  test.setTimeout(300_000)
  const desktop = await openDesktop(page)
  // The console holds one of the kernel's 64 terminals. Desktop has opened the first window.
  const windows = 63
  let last = FIRST_TERMINAL
  for (let count = 1; count < windows; count++) last = await openTerminalWindow(page, desktop)
  await command(page, 'echo full', 'full')

  const refused = await desktop.evaluate((d) =>
    Promise.all(Array.from({ length: 3 }, () => d.openNewTerminal())),
  )
  expect(refused).toEqual([null, null, null])
  const bar = confirmBar(page, NOTICE)
  await expect(bar.locator('.wos-confirm-title')).toHaveText(
    'Too many terminals are open. Close one to open another.',
  )
  await bar.getByRole('button', { name: 'Dismiss' }).click()
  await expect(bar).toBeHidden()
  await expect(page.locator('.wos-win')).toHaveCount(windows)

  await windowFrame(page, last).locator('.wos-win-close').click()
  const next = await openTerminalWindow(page, desktop)
  await expect(windowFrame(page, last)).toHaveCount(0)
  await expect(windowFrame(page, next).locator('.wos-win-title')).toHaveText('Terminal 64')
  await command(page, 'echo back', 'back')
})
