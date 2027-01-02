import { expect, type Page } from '@playwright/test'
import type { BootedSystem } from '@waffle-os/runtime'
import { WasiErrno } from '../../src/session/terminal-io'
import { LiveConfirm, NOTICE } from '../../src/ui/recovery'
import { command, submit } from './console'
import {
  FIRST_TERMINAL,
  focusWindow,
  openDesktop,
  openTerminalWindow,
  windowFrame,
} from './desktop'
import { closeButton } from './desktop-controls'
import { queueTerminals } from './early'
import { confirmBar, current, screen, test } from './workspace'

const FULL = 'Too many terminals are open. Close one to open another.'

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
  await expect.poll(() => screen(page)).toContain('~\n❯ echo $((42))\n42\n')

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
  await expect.poll(() => screen(page)).toMatch(/~\n❯$/)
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
    'Terminal 2 could not open. Init has lost its connection to the page. Reboot to open new terminals.',
  )
  await command(page, 'echo back', 'back')
  await expect(bar).toBeVisible()
  await bar.getByRole('button', { name: 'Dismiss' }).click()
  await expect(bar).toBeHidden()
})

/** A booted system has at least the fewest terminals. No kernel has more than the most. */
const TerminalCount = { Fewest: 32, Most: 1024 } as const

/**
 * Takes every terminal the kernel has left. The page asks for a window's terminal in the same way,
 * but these have no window and no shell, so hundreds of them cost little.
 */
async function takeTerminals(page: Page) {
  const session = await current(page)
  return session.evaluate(async (s, most) => {
    const boot = Reflect.get(s, 'booted') as BootedSystem
    for (let taken = 0; taken <= most; taken++) {
      const terminal = boot.openTerminal()
      try {
        await terminal.ready
      } catch (error) {
        terminal.close()
        return { taken, errno: (error as { errno?: number }).errno }
      }
    }
    throw new Error('The kernel never refused a terminal')
  }, TerminalCount.Most)
}

test('the kernel refuses a full set of terminals and closing one makes room', async ({ page }) => {
  test.setTimeout(300_000)
  const desktop = await openDesktop(page)
  await openTerminalWindow(page, desktop)
  const last = await openTerminalWindow(page, desktop)
  const windows = 3
  const { taken, errno } = await takeTerminals(page)
  expect(errno).toBe(WasiErrno.ENOSPC)
  // The console holds one too.
  expect(1 + windows + taken).toBeGreaterThanOrEqual(TerminalCount.Fewest)
  await command(page, 'echo full', 'full')

  const refused = await desktop.evaluate((d) =>
    Promise.all(Array.from({ length: 3 }, () => d.openNewTerminal())),
  )
  expect(refused).toEqual([null, null, null])
  const bar = confirmBar(page, NOTICE)
  const title = bar.locator('.wos-confirm-title')
  await expect(title).toHaveText(FULL)
  await bar.getByRole('button', { name: 'Dismiss' }).click()
  await expect(bar).toBeHidden()
  await expect(page.locator('.wos-win')).toHaveCount(windows)

  // The next window takes the only free terminal and the first number the refused ones gave back.
  await closeButton(windowFrame(page, last)).click()
  const next = await openTerminalWindow(page, desktop)
  await expect(windowFrame(page, last)).toHaveCount(0)
  await expect(windowFrame(page, next).locator('.window-title')).toHaveText('Terminal 4')
  await command(page, 'echo back', 'back')
  expect(await desktop.evaluate((d) => d.openNewTerminal())).toBeNull()
  await expect(title).toHaveText(FULL)
})
