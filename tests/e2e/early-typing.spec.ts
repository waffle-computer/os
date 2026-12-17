import { expect, type Page } from '@playwright/test'
import { Phase } from '../../src/session/state'
import { ShellMode, type ShellModeValue } from '../../src/wm'
import { command, paste, submit } from './console'
import { FIRST_TERMINAL, loadDesktopModule, windowFrame } from './desktop'
import {
  confirmBar,
  current,
  follower,
  halted,
  holdAsset,
  loaded,
  phase,
  ready,
  sessionState,
  shellUrl,
  test,
} from './workspace'

const TERMINAL_WASM = '**/ghostty-vt-*.wasm'
/** A package every boot installs before it starts init. */
const BOOT_PACKAGE = '**/bash.wasm'
const LOG = '~/typed'
const LOG_PATH = '/home/user/typed'
const CONSOLE_TTY = '/dev/console'
const WINDOW_TTY = /^\/dev\/pts\/\d+$/

test.describe.configure({ timeout: 180_000 })

/** Holds every terminal window's port, so the boot is live and no terminal can be typed into. */
async function holdTerminals(page: Page) {
  const session = await current(page)
  await session.evaluate((s) => {
    const gate = Promise.withResolvers<void>()
    const open = s.openExtraTerminal.bind(s)
    s.openExtraTerminal = async (...args) => {
      await gate.promise
      return open(...args)
    }
    Reflect.set(globalThis, 'releaseTerminals', gate.resolve)
  })
  return () => page.evaluate(() => (Reflect.get(globalThis, 'releaseTerminals') as () => void)())
}

async function logged(page: Page): Promise<readonly string[]> {
  const session = await current(page)
  const text = await session.evaluate(
    (s, path) => s.runtime.filesystem.readText(path).catch(() => ''),
    LOG_PATH,
  )
  return (text ?? '').split('\n').filter(Boolean)
}

const enter = async (page: Page, line: string) => {
  await page.keyboard.type(line)
  await page.keyboard.press('Enter')
}

async function terminalIds(page: Page) {
  const desktop = await loadDesktopModule(page)
  return desktop.evaluate((d) => d.desktopSnapshot().windowIds)
}

/** Opens `mode`, typing at each moment before its first shell has a terminal. */
async function typeThroughBoot(page: Page, mode: ShellModeValue) {
  const wasm = await holdAsset(page, TERMINAL_WASM)
  const boot = await holdAsset(page, BOOT_PACKAGE)
  await page.goto(shellUrl('/', mode))

  // No terminal exists anywhere on the page.
  await expect.poll(() => wasm.count()).toBeGreaterThan(0)
  await enter(page, `tty >${LOG}; echo none >>${LOG}`)
  await page.keyboard.type('echo half')
  wasm.release()

  // The console is up and the system is still booting.
  await loaded(page)
  await expect.poll(() => boot.count()).toBeGreaterThan(0)
  await expect(page.locator('#terminal textarea')).toBeFocused()
  await enter(page, ` >>${LOG}`)
  await paste(page, `echo pasted >>${LOG}`)
  await page.keyboard.press('Enter')
  if (mode === ShellMode.Console) {
    boot.release()
    return
  }

  // The system is up and Terminal 1 is not.
  const release = await holdTerminals(page)
  boot.release()
  await expect.poll(() => phase(page), { timeout: 60_000 }).toBe(Phase.Ready)
  await enter(page, `echo opening >>${LOG}`)
  await release()
}

const TYPED = ['none', 'half', 'pasted'] as const

test('Desktop: typing at any moment of a boot runs in Terminal 1, once and in order', async ({
  page,
}) => {
  await typeThroughBoot(page, ShellMode.Desktop)
  await ready(page)
  await enter(page, `echo ready >>${LOG}`)
  const expected = [...TYPED, 'opening', 'ready']
  await expect.poll(async () => (await logged(page)).slice(1)).toEqual(expected)
  expect((await logged(page))[0]).toMatch(WINDOW_TTY)
  expect(await terminalIds(page)).toEqual([FIRST_TERMINAL])
})

test('Console: typing at any moment of a boot runs on the console, once and in order', async ({
  page,
}) => {
  await typeThroughBoot(page, ShellMode.Console)
  await ready(page)
  await enter(page, `echo ready >>${LOG}`)
  await expect.poll(() => logged(page)).toEqual([CONSOLE_TTY, ...TYPED, 'ready'])
})

test('after a reboot, typing waits for the new Terminal 1', async ({ page }) => {
  await page.goto(shellUrl('/', ShellMode.Desktop))
  await ready(page)
  const { bootId } = await sessionState(page)
  const release = await holdTerminals(page)
  await submit(page, 'reboot')
  await expect
    .poll(() => sessionState(page), { timeout: 60_000 })
    .toMatchObject({ phase: Phase.Ready, bootId: bootId! + 1 })
  await enter(page, `tty >${LOG}; echo rebooted >>${LOG}`)
  await release()
  await ready(page)
  await expect.poll(async () => (await logged(page)).slice(1)).toEqual(['rebooted'])
  expect((await logged(page))[0]).toMatch(WINDOW_TTY)
})

test('a later terminal takes typing only when no window has the keyboard', async ({ page }) => {
  await page.goto(shellUrl('/', ShellMode.Desktop))
  await ready(page)
  await command(page, `echo start >${LOG}`)
  const release = await holdTerminals(page)
  // Terminal 1 is what the user sees, so it keeps getting the keys while another one opens.
  await page.keyboard.press('Alt+Shift+Enter')
  await command(page, `echo first >>${LOG}`)
  await page.keyboard.type('exit')
  await page.keyboard.press('Enter')
  await expect(windowFrame(page, FIRST_TERMINAL)).toHaveCount(0)
  // Nothing is left to type into: the keys are for the terminal that is opening.
  await page.getByRole('button', { name: 'New terminal', exact: true }).click()
  await enter(page, `echo second >>${LOG}`)
  await release()
  await expect.poll(() => logged(page), { timeout: 60_000 }).toEqual(['start', 'first', 'second'])
})

test('Ctrl+C before the shell starts takes back what was typed', async ({ page }) => {
  const wasm = await holdAsset(page, TERMINAL_WASM)
  await page.goto(shellUrl('/', ShellMode.Desktop))
  await expect.poll(() => wasm.count()).toBeGreaterThan(0)
  await page.keyboard.type(`echo abandoned >>${LOG}`)
  await page.keyboard.press('Control+c')
  await enter(page, `echo kept >>${LOG}`)
  wasm.release()
  await ready(page)
  await expect.poll(() => logged(page)).toEqual(['kept'])
})

test('typing in a following tab is not run when that tab boots later', async ({ page }) => {
  await page.goto(shellUrl('/', ShellMode.Desktop))
  await ready(page)
  const other = await follower(page)
  await expect(confirmBar(other, 'following')).toBeVisible()
  await enter(other, `echo stale >>${LOG}`)
  await page.close()
  await ready(other)
  await enter(other, `echo fresh >>${LOG}`)
  await expect.poll(() => logged(other)).toEqual(['fresh'])
})

test('a word still being composed goes to Terminal 1 with the rest', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'Only Chromium can drive an input method from a test.')
  const boot = await holdAsset(page, BOOT_PACKAGE)
  await page.goto(shellUrl('/', ShellMode.Desktop))
  await loaded(page)
  await expect.poll(() => boot.count()).toBeGreaterThan(0)
  await expect(page.locator('#terminal textarea')).toBeFocused()
  await page.keyboard.type('echo ')
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Input.imeSetComposition', { text: 'word', selectionStart: 4, selectionEnd: 4 })
  boot.release()
  await ready(page)
  await enter(page, ` >>${LOG}`)
  await expect.poll(() => logged(page)).toEqual(['word'])
})

test.describe('on a phone', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } })

  /** What a soft keyboard does for a key that inserts text. */
  const softType = (page: Page, text: string) =>
    page.locator('#terminal textarea').evaluate((element, data) => {
      const edit = { data, inputType: 'insertText' }
      element.dispatchEvent(new InputEvent('beforeinput', edit))
      element.dispatchEvent(new InputEvent('input', edit))
    }, text)

  test('the soft keyboard types into Terminal 1 before it opens', async ({ page }) => {
    const boot = await holdAsset(page, BOOT_PACKAGE)
    await page.goto(shellUrl('/', ShellMode.Desktop))
    await loaded(page)
    await expect.poll(() => boot.count()).toBeGreaterThan(0)
    await softType(page, 'echo soft')
    const release = await holdTerminals(page)
    boot.release()
    await expect.poll(() => phase(page), { timeout: 60_000 }).toBe(Phase.Ready)
    await softType(page, ` >>${LOG}`)
    await page.locator('#terminal textarea').press('Enter')
    await release()
    await ready(page)
    await enter(page, `echo hard >>${LOG}`)
    await expect.poll(() => logged(page)).toEqual(['soft', 'hard'])
  })

  test('the touch keys reach the first shell in order with typing', async ({ page }) => {
    const boot = await holdAsset(page, BOOT_PACKAGE)
    await page.goto(shellUrl('/', ShellMode.Console))
    await loaded(page)
    await expect.poll(() => boot.count()).toBeGreaterThan(0)
    const key = (name: string) =>
      page
        .getByRole('group', { name: 'Terminal keys' })
        .getByRole('button', { name, exact: true })
        .tap()
    await softType(page, `echo abandoned >>${LOG}`)
    await key('Ctrl-C')
    await softType(page, `cho kept >>${LOG}`)
    for (let i = 0; i < `cho kept >>${LOG}`.length; i++) await key('←')
    await softType(page, 'e')
    await page.keyboard.press('Enter')
    boot.release()
    await ready(page)
    await expect.poll(() => logged(page)).toEqual(['kept'])
    await enter(page, 'exit')
    await halted(page)
  })
})
