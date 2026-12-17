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
  screen,
  sessionState,
  shellUrl,
  test,
} from './workspace'

const TERMINAL_WASM = '**/ghostty-vt-*.wasm'
/** A package every boot installs before it starts init. */
const BOOT_PACKAGE = '**/bash.wasm'
const LOG = '~/typed'
const LOG_PATH = '/home/user/typed'
const STARTUP_FILE = '/home/user/.bashrc'
const STARTING = 'Starting shell…'
const NO_TERMINAL = 'No terminal running'
const SECOND_TERMINAL = 'terminal-2'
const GATE = '/tmp/go'
const LETTERS = 'abcdefghijklmnopqrstuvwxyz'
/** A startup file's slow part, which lasts until `openGate`. */
const WAIT_FOR_GATE = `until [ -e ${GATE} ]; do sleep 0.05; done`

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

async function readLines(page: Page, path: string): Promise<readonly string[]> {
  const session = await current(page)
  const text = await session.evaluate(
    (s, file) => s.runtime.filesystem.readText(file).catch(() => ''),
    path,
  )
  return (text ?? '').split('\n').filter(Boolean)
}

const logged = (page: Page) => readLines(page, LOG_PATH)

async function writeFile(page: Page, path: string, text: string) {
  const session = await current(page)
  await session.evaluate(
    (s, file) =>
      s.runtime.filesystem.writeFile(file.path, new TextEncoder().encode(file.text), {
        mode: 0o644,
      }),
    { path, text },
  )
}

const openGate = (page: Page) => writeFile(page, GATE, '')

/** Boots `mode` with `lines` as the user's bash startup file, up to when its shells run them. */
async function bootWithStartupFile(page: Page, mode: ShellModeValue, lines: readonly string[]) {
  await page.goto(shellUrl('/', mode))
  await ready(page)
  await writeFile(page, STARTUP_FILE, `${lines.join('\n')}\n`)
  const session = await current(page)
  expect(await session.evaluate((s) => s.checkpoint())).toMatchObject({ ok: true })
  await page.reload()
  await loaded(page)
  await expect.poll(() => phase(page), { timeout: 60_000 }).toBe(Phase.Ready)
}

const enter = async (page: Page, line: string) => {
  await page.keyboard.type(line)
  await page.keyboard.press('Enter')
}

const status = (page: Page) => page.getByRole('status')

/** The console is up and can be typed into, and the system is still booting. */
async function expectBooting(page: Page, boot: Awaited<ReturnType<typeof holdAsset>>) {
  await loaded(page)
  await expect.poll(() => boot.count()).toBeGreaterThan(0)
  await expect(page.locator('#terminal textarea')).toBeFocused()
}

/** Opens `mode` with a boot that goes on once the returned hold is released. */
async function openBooting(page: Page, mode: ShellModeValue) {
  const boot = await holdAsset(page, BOOT_PACKAGE)
  await page.goto(shellUrl('/', mode))
  await expectBooting(page, boot)
  return boot
}

/** What a soft keyboard does for text it inserts. */
const softType = (page: Page, text: string) =>
  page.evaluate((data) => {
    const edit = { data, inputType: 'insertText', bubbles: true }
    const input = document.activeElement!
    input.dispatchEvent(new InputEvent('beforeinput', edit))
    input.dispatchEvent(new InputEvent('input', edit))
  }, text)

/**
 * Types with `key` from a booting system until the page says Ready, without a break, and checks
 * that every key reached Terminal 1.
 */
async function typeWithoutBreak(page: Page, key: (text: string) => Promise<unknown>) {
  const boot = await openBooting(page, ShellMode.Desktop)
  await page.keyboard.type('echo ')
  boot.release()
  let typed = ''
  while (!(await status(page).textContent())?.includes('Ready')) {
    const letter = LETTERS.charAt(typed.length % LETTERS.length)
    await key(letter)
    typed += letter
  }
  await enter(page, ` >>${LOG}`)
  await expect.poll(() => logged(page)).toEqual([typed])
}

async function terminalIds(page: Page) {
  const desktop = await loadDesktopModule(page)
  return desktop.evaluate((d) => d.desktopSnapshot().windowIds)
}

const PROMPT = '~ $ '

/** The terminal shows each of `commands` once, at a prompt and in order, and nothing typed elsewhere. */
async function expectTyped(page: Page, commands: readonly string[]) {
  const names = commands.map((line) => line.split(' ', 1)[0]!)
  const typed = async () => {
    const lines = (await screen(page)).split('\n')
    return lines.filter((line) => names.some((name) => line.includes(name)))
  }
  // The display may still be drawing the last line when its command has already run.
  await expect.poll(typed).toEqual(commands.map((line) => PROMPT + line))
}

/** Opens `mode`, typing at each moment before its first shell has a terminal. */
async function typeThroughBoot(page: Page, mode: ShellModeValue) {
  const wasm = await holdAsset(page, TERMINAL_WASM)
  const boot = await holdAsset(page, BOOT_PACKAGE)
  await page.goto(shellUrl('/', mode))

  // No terminal exists anywhere on the page.
  await expect.poll(() => wasm.count()).toBeGreaterThan(0)
  await enter(page, 'time true')
  await page.keyboard.type('echo half')
  wasm.release()

  await expectBooting(page, boot)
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
  await expect(status(page)).toHaveText(STARTING)
  await expect(page.locator('#terminal textarea')).toBeFocused()
  await enter(page, `echo opening >>${LOG}`)
  await release()
}

const commandsFor = (words: readonly string[]) =>
  ['time true'].concat(words.map((word) => `echo ${word} >>${LOG}`))

/**
 * Checks that what was typed during the boot ran, and that typing goes on as usual after it. It
 * waits for the last prompt first: as on Linux, a line typed while a command runs is echoed there
 * and then, and again at its prompt.
 */
async function expectEarlyTyping(page: Page, words: readonly string[]) {
  await ready(page)
  const early = commandsFor(words)
  const idle = `${PROMPT}${early.at(-1)}\n${PROMPT.trimEnd()}`
  await expect.poll(async () => (await screen(page)).endsWith(idle)).toBe(true)
  await enter(page, `echo ready >>${LOG}`)
  const all = words.concat('ready')
  await expect.poll(() => logged(page)).toEqual(all)
  await expectTyped(page, commandsFor(all))
  expect(await screen(page)).toMatch(/^real\s+0m0\./m)
}

test('Desktop: typing at any moment of a boot runs in Terminal 1, once and in order', async ({
  page,
}) => {
  await typeThroughBoot(page, ShellMode.Desktop)
  await expectEarlyTyping(page, ['half', 'pasted', 'opening'])
  expect(await terminalIds(page)).toEqual([FIRST_TERMINAL])
})

test('Console: typing at any moment of a boot runs on the console, once and in order', async ({
  page,
}) => {
  await typeThroughBoot(page, ShellMode.Console)
  await expectEarlyTyping(page, ['half', 'pasted'])
})

test('Desktop: no key is lost while the console gives way to Terminal 1', async ({ page }) => {
  await typeWithoutBreak(page, (letter) => page.keyboard.press(letter))
})

test('the launcher keeps the keyboard when Terminal 1 opens under it', async ({ page }) => {
  const boot = await openBooting(page, ShellMode.Desktop)
  await page.keyboard.type('echo under')
  const launcher = page.getByRole('menu')
  await page.locator('[data-action="launcher"]').click()
  await expect(launcher).toBeVisible()
  boot.release()
  await expect(status(page)).toContainText('Ready', { timeout: 60_000 })
  await expect(launcher).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(launcher).toBeHidden()
  await enter(page, ` >>${LOG}`)
  await expect.poll(() => logged(page)).toEqual(['under'])
})

for (const mode of [ShellMode.Desktop, ShellMode.Console]) {
  test(`${mode}: "Ready" and typing wait for a shell whose startup file is slow`, async ({
    page,
  }) => {
    await bootWithStartupFile(page, mode, [WAIT_FOR_GATE])
    if (mode === ShellMode.Desktop) {
      await expect(windowFrame(page, FIRST_TERMINAL)).toBeVisible()
      await expect(page.locator('.wos-top-title')).toHaveText(STARTING)
    }
    await enter(page, `echo held >>${LOG}`)
    await expect(status(page)).toHaveText(STARTING)
    expect(await screen(page)).not.toContain('held')
    expect(await logged(page)).toEqual([])

    await openGate(page)
    await ready(page)
    await expect.poll(() => logged(page)).toEqual(['held'])
    await expectTyped(page, [`echo held >>${LOG}`])
  })

  test(`${mode}: a startup file that asks the terminal gets its answer, not the typing`, async ({
    page,
  }) => {
    const answers = '/tmp/answers'
    await bootWithStartupFile(page, mode, [
      WAIT_FOR_GATE,
      "IFS= read -rsd R -p $'\\033[6n' answer",
      `printf '%s\\n' "\${answer#?}" >>${answers}`,
    ])
    await enter(page, `echo typed >>${LOG}`)
    await openGate(page)
    await ready(page)
    await expect.poll(() => logged(page)).toEqual(['typed'])
    await expectTyped(page, [`echo typed >>${LOG}`])
    // In Desktop mode the console's shell asks too.
    const asked = mode === ShellMode.Desktop ? 2 : 1
    await expect.poll(() => readLines(page, answers)).toHaveLength(asked)
    for (const answer of await readLines(page, answers)) expect(answer).toMatch(/^\[\d+;\d+$/)
  })
}

test('a startup file that prompts for something takes the typing', async ({ page }) => {
  await bootWithStartupFile(page, ShellMode.Console, [
    "printf 'Name? '",
    'read -r name',
    `echo "name $name" >>${LOG}`,
  ])
  await enter(page, 'maple')
  await expect.poll(() => logged(page)).toEqual(['name maple'])
  await ready(page)
})

test('a program that never prompts still gets the keyboard', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'It waits out the longest hold, the same in every engine.')
  await bootWithStartupFile(page, ShellMode.Desktop, [
    'read -r line',
    `echo "line $line" >>/tmp/lines`,
  ])
  await enter(page, 'quiet')
  await expect(status(page)).toHaveText(STARTING)
  await expect
    .poll(() => readLines(page, '/tmp/lines'), { timeout: 90_000 })
    .toEqual(['line quiet'])
  await ready(page)
})

test('with no terminal left the page says so, until a new terminal has one', async ({ page }) => {
  await bootWithStartupFile(page, ShellMode.Desktop, [WAIT_FOR_GATE, 'exit'])
  await enter(page, `echo lost >>${LOG}`)
  await openGate(page)
  await expect(status(page)).toHaveText(NO_TERMINAL)
  await expect(page.getByText('No windows open')).toBeVisible()

  await writeFile(page, STARTUP_FILE, '')
  await page.getByRole('button', { name: 'New terminal', exact: true }).click()
  await enter(page, `echo fresh >>${LOG}`)
  await ready(page)
  await expect.poll(() => logged(page)).toEqual(['fresh'])
})

const closeWindow = async (page: Page, id: string) => {
  await windowFrame(page, id).locator('.wos-win-close').click()
  await expect(windowFrame(page, id)).toHaveCount(0)
}

test('closing Terminal 1, the only one, takes "Ready" away until another is ready', async ({
  page,
}) => {
  await page.goto(shellUrl('/', ShellMode.Desktop))
  await ready(page)
  await closeWindow(page, FIRST_TERMINAL)
  await expect(status(page)).toHaveText(NO_TERMINAL)
  await page.keyboard.press('Alt+Shift+Enter')
  await ready(page)
})

test('closing a ready Terminal 1 shows how far the second one is', async ({ page }) => {
  await page.goto(shellUrl('/', ShellMode.Desktop))
  await ready(page)
  await writeFile(page, STARTUP_FILE, `${WAIT_FOR_GATE}\n`)
  await page.keyboard.press('Alt+Shift+Enter')
  await expect(windowFrame(page, SECOND_TERMINAL)).toBeVisible()
  await expect(status(page)).toHaveText(STARTING)
  await closeWindow(page, FIRST_TERMINAL)
  await expect(status(page)).toHaveText(STARTING)
  await expect(page.locator('.wos-top-title')).toHaveText(STARTING)
  await openGate(page)
  await ready(page)
  await expect(page.locator('.wos-top-title')).toHaveText('Terminal 2')

  // With another one ready in front, closing it changes nothing.
  await page.keyboard.press('Alt+Shift+Enter')
  await expect(windowFrame(page, 'terminal-3')).toBeVisible()
  await ready(page)
  await closeWindow(page, SECOND_TERMINAL)
  await expect(status(page)).toContainText('Ready')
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
  await enter(page, `echo rebooted >>${LOG}`)
  await release()
  await ready(page)
  await expect.poll(() => logged(page)).toEqual(['rebooted'])
  await expectTyped(page, [`echo rebooted >>${LOG}`])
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
  const boot = await openBooting(page, ShellMode.Desktop)
  await page.keyboard.type('echo ')
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Input.imeSetComposition', { text: 'word', selectionStart: 4, selectionEnd: 4 })
  boot.release()
  await expect.poll(() => screen(page), { timeout: 60_000 }).toMatch(/~ \$ echo word$/)
  await enter(page, ` >>${LOG}`)
  await expect.poll(() => logged(page)).toEqual(['word'])
})

test.describe('on a phone', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } })

  test('no soft key is lost while the console gives way to Terminal 1', async ({ page }) => {
    await typeWithoutBreak(page, (letter) => softType(page, letter))
  })

  test('the soft keyboard types into Terminal 1 before it opens', async ({ page }) => {
    const boot = await openBooting(page, ShellMode.Desktop)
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
    const boot = await openBooting(page, ShellMode.Console)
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
