import { expect, type Page } from '@playwright/test'
import { Phase, Wait } from '../../src/session/state'
import { INPUT_QUEUE_FULL } from '../../src/session/terminal-io'
import { NOTICE, RecoveryBanner } from '../../src/ui/recovery'
import { ShellMode, type ShellModeValue } from '../../src/shell-mode'
import { command, paste, shellPid, submit } from './console'
import { FIRST_TERMINAL, loadDesktopModule, openDesktop, windowFrame } from './desktop'
import { closeButton, desktopNotice, openSystemMenu, systemItem, task } from './desktop-controls'
import {
  aroundOpens,
  BOOT_PACKAGE,
  openWithoutTerminal,
  queueTerminals,
  softEdit,
  softType,
  TERMINAL_WASM,
} from './early'
import { holdAsset, waitForAsset } from './held-asset'
import { navigate } from './navigation'
import {
  confirmBar,
  current,
  follower,
  halted,
  loaded,
  mirrorReady,
  phase,
  ready,
  screen,
  sessionState,
  shellUrl,
  test,
  waitForReboot,
  WorkspaceProfile,
} from './workspace'

const LOG = '~/typed'
const LOG_PATH = '/home/user/typed'
const STARTUP_FILE = '/home/user/.bashrc'
const STARTING = 'Starting shell…'
const SHELL_ENDED = 'Shell ended'
const SECOND_TERMINAL = 'terminal-2'
const MIB = 1024 * 1024
const GATE = '/tmp/go'
const LETTERS = 'abcdefghijklmnopqrstuvwxyz'
/** A startup file's slow part, which lasts until `openGate`. */
const WAIT_FOR_GATE = `until [ -e ${GATE} ]; do sleep 0.05; done`

test.describe.configure({ timeout: 180_000 })

/** Holds every terminal window's port, so the boot is live and no terminal can be typed into. */
async function holdTerminals(page: Page) {
  const around = await aroundOpens(await current(page))
  await around.evaluate((wrap) => {
    const gate = Promise.withResolvers<void>()
    wrap(async (open, ...args) => {
      await gate.promise
      return open(...args)
    })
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
  await navigate(page, shellUrl('/', mode))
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
  await waitForAsset(page, boot)
  await expect(page.locator('#terminal textarea')).toBeFocused()
}

/** Opens `mode` with a boot that goes on once the returned hold is released. */
async function openBooting(page: Page, mode: ShellModeValue) {
  const boot = await holdAsset(page, BOOT_PACKAGE)
  await navigate(page, shellUrl('/', mode))
  await expectBooting(page, boot)
  return boot
}

/**
 * Composes `word` and confirms it with Enter as Safari reports it: the composition ends before the
 * Enter that ended it, whose key code still says an input method has it.
 */
const composeWord = (page: Page, word: string) =>
  page.evaluate((data) => {
    const field = document.activeElement as HTMLTextAreaElement
    const send = (event: Event) => field.dispatchEvent(event)
    const inputType = 'insertCompositionText'
    send(new CompositionEvent('compositionstart', { bubbles: true }))
    send(new CompositionEvent('compositionupdate', { bubbles: true, data }))
    field.value = data
    send(new InputEvent('input', { bubbles: true, data, inputType, isComposing: true }))
    send(new CompositionEvent('compositionend', { bubbles: true, data }))
    for (const type of ['keydown', 'keyup']) {
      const key = { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }
      const enter = new KeyboardEvent(type, key)
      Object.defineProperty(enter, 'keyCode', { value: 229 })
      send(enter)
    }
  }, word)

/** A character typed with AltGraph, as a layout that puts it on Ctrl+Alt sends it. */
const altGraph = (page: Page, key: string, code: string) =>
  page.evaluate(
    ({ key, code }) => {
      const init = { key, code, ctrlKey: true, altKey: true, modifierAltGraph: true }
      const target = document.activeElement!
      const press = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true })
      if (target.dispatchEvent(press)) document.execCommand('insertText', false, key)
      target.dispatchEvent(new KeyboardEvent('keyup', { ...init, bubbles: true }))
    },
    { key, code },
  )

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

const INPUT = '❯ '
const PROMPT = '~\n' + INPUT

/** The terminal shows each of `commands` once, at a prompt and in order, and nothing typed elsewhere. */
async function expectTyped(page: Page, commands: readonly string[]) {
  const names = commands.map((line) => line.split(' ', 1)[0]!)
  const typed = async () => {
    const lines = (await screen(page)).split('\n')
    return lines.flatMap((line, index) =>
      names.some((name) => line.includes(name)) ? [lines[index - 1] + '\n' + line] : [],
    )
  }
  // The display may still be drawing the last line when its command has already run.
  await expect.poll(typed).toEqual(commands.map((line) => PROMPT + line))
}

/** Opens `mode`, typing at each moment before its first shell has a terminal. */
async function typeThroughBoot(page: Page, mode: ShellModeValue) {
  const wasm = await holdAsset(page, TERMINAL_WASM)
  const boot = await holdAsset(page, BOOT_PACKAGE)
  await navigate(page, shellUrl('/', mode))

  // No terminal exists anywhere on the page.
  await waitForAsset(page, wasm)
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
  await expect(windowFrame(page, FIRST_TERMINAL).locator('textarea:focus')).toHaveCount(1)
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
  expectTimed(await screen(page))
}

/** `time true` ran at its prompt: its report follows it, before the next prompt. */
function expectTimed(text: string) {
  const lines = text.split('\n')
  const typed = lines.indexOf(`${INPUT}time true`)
  const report = lines.findIndex(
    (line, index) => index > typed && /^real\s+\d+m[\d.]+s$/.test(line),
  )
  const next = lines.findIndex((line, index) => index > typed && line.startsWith(INPUT.trimEnd()))
  expect(typed).toBeGreaterThanOrEqual(0)
  expect(report).toBeGreaterThan(typed)
  expect(next).toBeGreaterThan(report)
}

test.describe('during cold boot', () => {
  test.use({ workspaceProfile: WorkspaceProfile.Cold })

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

  test('Desktop: no key is lost while the stage gives way to Terminal 1', async ({ page }) => {
    await typeWithoutBreak(page, (letter) => page.keyboard.press(letter))
  })

  test('the system menu keeps the keyboard when Terminal 1 opens under it', async ({ page }) => {
    const boot = await openBooting(page, ShellMode.Desktop)
    await page.keyboard.type('echo under')
    // The desktop mounts at boot, before the first port hands typing to the terminal.
    const terminals = await queueTerminals(page)
    boot.release()
    await expect.poll(terminals.asked, { timeout: 60_000 }).toBe(1)
    await expect(status(page)).toHaveText(STARTING)
    const menu = await openSystemMenu(page)
    await expect(systemItem(page, 'Command bar')).toBeFocused()
    await terminals.open(0)
    // The menu makes the rest of the desktop inert, including the shell's status.
    await expect(page.locator('#boot-progress')).toContainText('Ready', { timeout: 60_000 })
    await expect(menu).toBeVisible()
    await expect(systemItem(page, 'Command bar')).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(menu).toBeHidden()
    await expect(windowFrame(page, FIRST_TERMINAL).locator('.ghostty-webgpu-input')).toBeFocused()
    await enter(page, ` >>${LOG}`)
    await expect.poll(() => logged(page)).toEqual(['under'])
  })
})

for (const mode of [ShellMode.Desktop, ShellMode.Console]) {
  test(`${mode}: "Ready" and typing wait for a shell whose startup file is slow`, async ({
    page,
  }) => {
    await bootWithStartupFile(page, mode, [WAIT_FOR_GATE])
    if (mode === ShellMode.Desktop) {
      await expect(windowFrame(page, FIRST_TERMINAL)).toBeVisible()
      await expect(desktopNotice(page)).toBeVisible()
      await expect(desktopNotice(page)).toHaveText(STARTING)
    }
    await enter(page, `echo held >>${LOG}`)
    await paste(page, 'x'.repeat(MIB + 1))
    await expect(confirmBar(page, NOTICE)).toContainText(INPUT_QUEUE_FULL)
    await expect(status(page)).toHaveText(STARTING)
    expect(await screen(page)).not.toContain(INPUT_QUEUE_FULL)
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
    // One shell asked, so one answer.
    await expect
      .poll(() => readLines(page, answers))
      .toEqual([expect.stringMatching(/^\[\d+;\d+$/)])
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

test('a silent startup file gets the keyboard while Ready waits for Bash', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'It waits out the longest hold, the same in every engine.')
  const lines = '/tmp/lines'
  await bootWithStartupFile(page, ShellMode.Desktop, [
    'read -rs first',
    `echo "$first" >${lines}`,
    'read -rs second',
    `echo "$second" >>${lines}`,
  ])
  await enter(page, 'quiet')
  await expect(status(page)).toHaveText(STARTING)
  await expect.poll(() => readLines(page, lines), { timeout: 90_000 }).toEqual(['quiet'])
  await expect(status(page)).toHaveText(STARTING)
  expect(await screen(page)).not.toContain(INPUT.trimEnd())
  await enter(page, 'again')
  await ready(page)
  expect(await readLines(page, lines)).toEqual(['quiet', 'again'])
})

test('with no terminal left the page says so, until a new terminal has one', async ({ page }) => {
  await bootWithStartupFile(page, ShellMode.Desktop, [WAIT_FOR_GATE, 'exit'])
  await enter(page, `echo lost >>${LOG}`)
  await openGate(page)
  await expect(status(page)).toHaveText(SHELL_ENDED)
  await expect(desktopNotice(page)).toBeVisible()
  await expect(desktopNotice(page)).toHaveText(SHELL_ENDED)

  await writeFile(page, STARTUP_FILE, '')
  await task(page, 'Terminal').click()
  await enter(page, `echo fresh >>${LOG}`)
  await ready(page)
  await expect.poll(() => logged(page)).toEqual(['fresh'])
})

const closeWindow = async (page: Page, id: string) => {
  await closeButton(windowFrame(page, id)).click()
  await expect(windowFrame(page, id)).toHaveCount(0)
}

test('closing Terminal 1, the only one, takes "Ready" away until another is ready', async ({
  page,
}) => {
  await navigate(page, shellUrl('/', ShellMode.Desktop))
  await ready(page)
  await closeWindow(page, FIRST_TERMINAL)
  await expect(status(page)).toHaveText(SHELL_ENDED)
  await page.keyboard.press('Alt+Shift+Enter')
  await ready(page)
})

async function expectSecondTerminal(page: Page) {
  const second = windowFrame(page, SECOND_TERMINAL)
  await expect(desktopNotice(page)).toBeHidden()
  await expect(second).toContainClass('is-focused')
  await expect(
    second.locator('.wos-win-bar').getByText('Terminal 2', { exact: true }),
  ).toBeVisible()
  await expect(task(page, 'Terminal')).toHaveAttribute('aria-current', 'true')
}

test('closing a ready Terminal 1 shows how far the second one is', async ({ page }) => {
  await navigate(page, shellUrl('/', ShellMode.Desktop))
  await ready(page)
  await writeFile(page, STARTUP_FILE, `${WAIT_FOR_GATE}\n`)
  await page.keyboard.press('Alt+Shift+Enter')
  await expect(windowFrame(page, SECOND_TERMINAL)).toBeVisible()
  await expect(status(page)).toHaveText(STARTING)
  await closeWindow(page, FIRST_TERMINAL)
  await expect(status(page)).toHaveText(STARTING)
  await expect(desktopNotice(page)).toBeVisible()
  await expect(desktopNotice(page)).toHaveText(STARTING)
  await openGate(page)
  await ready(page)
  await expectSecondTerminal(page)

  // With another one ready in front, closing it changes nothing.
  await page.keyboard.press('Alt+Shift+Enter')
  await expect(windowFrame(page, 'terminal-3')).toBeVisible()
  await ready(page)
  await closeWindow(page, SECOND_TERMINAL)
  await expect(status(page)).toContainText('Ready')
})

test('after a reboot, typing waits for the new Terminal 1', async ({ page }) => {
  await navigate(page, shellUrl('/', ShellMode.Desktop))
  await ready(page)
  const { bootId } = await sessionState(page)
  const release = await holdTerminals(page)
  await submit(page, 'reboot')
  await waitForReboot(page, bootId)
  await enter(page, `echo rebooted >>${LOG}`)
  await release()
  await ready(page)
  await expect.poll(() => logged(page)).toEqual(['rebooted'])
  await expectTyped(page, [`echo rebooted >>${LOG}`])
})

test('Ctrl+C before the shell starts takes back what was typed', async ({ page }) => {
  const wasm = await openWithoutTerminal(page)
  await page.keyboard.type(`echo abandoned >>${LOG}`)
  await page.keyboard.press('Control+c')
  await enter(page, `echo kept >>${LOG}`)
  wasm.release()
  await ready(page)
  await expect.poll(() => logged(page)).toEqual(['kept'])
})

test.describe('during cold Terminal 1 startup', () => {
  test.use({ workspaceProfile: WorkspaceProfile.Cold })

  test('Ctrl+C takes back a full queue of early typing', async ({ page }) => {
    const boot = await openBooting(page, ShellMode.Desktop)
    await paste(page, 'x'.repeat(MIB))
    await page.keyboard.press('Control+c')
    await enter(page, `echo after >>${LOG}`)
    boot.release()
    await ready(page)
    await expect.poll(() => logged(page)).toEqual(['after'])
  })

  test("a window opened while Terminal 1 starts takes none of Terminal 1's typing", async ({
    page,
  }) => {
    const boot = await openBooting(page, ShellMode.Desktop)
    await enter(page, `echo FIRST_ONLY >>${LOG}`)
    const terminals = await queueTerminals(page)
    boot.release()
    await expect.poll(terminals.asked, { timeout: 60_000 }).toBe(1)
    await page.keyboard.press('Alt+Shift+Enter')
    await terminals.open(1)
    await expect(windowFrame(page, SECOND_TERMINAL)).toBeVisible()
    await ready(page)
    await enter(page, `echo second >>${LOG}`)
    await expect.poll(() => logged(page)).toEqual(['second'])
    await expectTyped(page, [`echo second >>${LOG}`])

    // Terminal 1 never opens, and what was typed for it goes with it. Terminal 2 keeps the keyboard.
    await page.keyboard.type('echo mine')
    await terminals.refuse(0)
    await expect(windowFrame(page, FIRST_TERMINAL)).toHaveCount(0)
    await enter(page, ` >>${LOG}`)
    await expect.poll(() => logged(page)).toEqual(['second', 'mine'])
    await expect(page.locator('#console')).toBeHidden()
  })

  test('closing Terminal 1 while it starts leaves the keyboard with the window opened since', async ({
    page,
  }) => {
    const terminals = await closeWhileStarting(page)
    await page.keyboard.press('Alt+Shift+Enter')
    await terminals.open(1)
    await ready(page)
    await page.keyboard.type('echo mine')
    // Terminal 1's port comes through with no window left for it.
    await terminals.open(0)
    await expect.poll(terminals.closed).toBe(1)
    await enter(page, ` >>${LOG}`)
    await expect.poll(() => logged(page)).toEqual(['mine'])
    await expect(page.locator('#console')).toBeHidden()
    expect(await terminalIds(page)).toEqual([SECOND_TERMINAL])
  })

  test('with Terminal 1 closed and the next one refused, a third takes the keyboard', async ({
    page,
  }) => {
    const terminals = await closeWhileStarting(page)
    await terminals.open(0)
    await expect.poll(terminals.closed).toBe(1)
    await expect(desktopNotice(page)).toBeVisible()
    await expect(desktopNotice(page)).toHaveText(SHELL_ENDED)

    await page.keyboard.press('Alt+Shift+Enter')
    await terminals.refuse(1)
    await expect(confirmBar(page, NOTICE)).toContainText('Terminal 2 could not open.')
    await expect(desktopNotice(page)).toBeVisible()
    await expect(desktopNotice(page)).toHaveText(SHELL_ENDED)
    await expect(page.locator('#console')).toBeHidden()

    await page.keyboard.press('Alt+Shift+Enter')
    await terminals.open(2)
    await ready(page)
    await enter(page, `echo third >>${LOG}`)
    await expect.poll(() => logged(page)).toEqual(['third'])
  })
})

/** Boots Desktop and closes Terminal 1 while its port is held, with the holds for the next ones. */
async function closeWhileStarting(page: Page) {
  const boot = await openBooting(page, ShellMode.Desktop)
  const terminals = await queueTerminals(page, { holdFirstPort: true })
  boot.release()
  await expect.poll(terminals.asked, { timeout: 60_000 }).toBe(1)
  await closeWindow(page, FIRST_TERMINAL)
  return terminals
}

test('closing the terminal in front while another opens leaves the typing to the new one', async ({
  page,
}) => {
  await openDesktop(page)
  const terminals = await queueTerminals(page)
  await page.keyboard.press('Alt+Shift+Enter')
  await expect.poll(terminals.asked).toBe(1)
  await closeWindow(page, FIRST_TERMINAL)
  await enter(page, `echo MISSING >>${LOG}`)
  await terminals.open(0)
  await ready(page)
  expect(await terminalIds(page)).toEqual([SECOND_TERMINAL])
  await expect.poll(() => logged(page)).toEqual(['MISSING'])
  // Terminal 2 is the one on screen, and the command ran at its prompt.
  await expectSecondTerminal(page)
  await expectTyped(page, [`echo MISSING >>${LOG}`])
})

test('a terminal still opening at a reboot takes nothing into the next boot', async ({ page }) => {
  await openDesktop(page)
  const { bootId } = await sessionState(page)
  await closeWindow(page, FIRST_TERMINAL)
  const terminals = await queueTerminals(page)
  await task(page, 'Terminal').click()
  await expect.poll(terminals.asked).toBe(1)
  await enter(page, `echo STALE >>${LOG}`)
  await openSystemMenu(page)
  await systemItem(page, 'Reboot').click()

  await waitForReboot(page, bootId)
  // The next boot's Terminal 1 asks, then the old request comes through.
  await terminals.open(1)
  await terminals.open(0)
  await ready(page)
  await enter(page, `echo fresh >>${LOG}`)
  await expect.poll(() => logged(page)).toEqual(['fresh'])
  await expectTyped(page, [`echo fresh >>${LOG}`])
  expect(await terminalIds(page)).toEqual([FIRST_TERMINAL])
  await expect(status(page)).toContainText('Ready')
})

test('an Escape typed while a terminal opens does not close the system menu opened after it', async ({
  page,
}) => {
  await openDesktop(page)
  await closeWindow(page, FIRST_TERMINAL)
  const terminals = await queueTerminals(page)
  await page.keyboard.press('Alt+Shift+Enter')
  await expect.poll(terminals.asked).toBe(1)
  await page.keyboard.press('Escape')
  const menu = await openSystemMenu(page)
  await terminals.open(0)
  await expect(page.locator('#boot-progress')).toContainText('Ready')
  await expect(menu).toBeVisible()
  await expect(systemItem(page, 'Command bar')).toBeFocused()
})

test('several lines inserted as one edit before there is a terminal go in once', async ({
  page,
}) => {
  const wasm = await openWithoutTerminal(page)
  const lines = ['one', 'two', 'three'].map((word) => `echo ${word} >>${LOG}`)
  await page.keyboard.insertText(`${lines.join('\n')}\n`)
  wasm.release()
  await ready(page)
  await expect.poll(() => logged(page)).toEqual(['one', 'two', 'three'])
  // Nothing is left at the prompt.
  await enter(page, `echo four >>${LOG}`)
  await expect.poll(() => logged(page)).toEqual(['one', 'two', 'three', 'four'])
})

test('the Enter that confirms a composed word does not run the line', async ({ page }) => {
  const wasm = await openWithoutTerminal(page)
  const line = async () => {
    await page.keyboard.type('echo ')
    await composeWord(page, 'kana')
    await enter(page, ` more >>${LOG}`)
  }
  await line()
  wasm.release()
  await ready(page)
  await expect.poll(() => logged(page)).toEqual(['kana more'])
  // As in a terminal.
  await line()
  await expect.poll(() => logged(page)).toEqual(['kana more', 'kana more'])
})

test('control characters in a paste before there is a terminal are text, not keys', async ({
  page,
}) => {
  const wasm = await openWithoutTerminal(page)
  await enter(page, `echo first >>${LOG}`)
  await paste(page, `echo a\x03b\x04c\x1bd >>${LOG}`)
  await page.keyboard.press('Enter')
  wasm.release()
  await ready(page)
  await expect.poll(() => logged(page)).toEqual(['first', 'a b c d'])
  await paste(page, `echo e\x03f\x04g\x1bh >>${LOG}`)
  await page.keyboard.press('Enter')
  await expect.poll(() => logged(page)).toEqual(['first', 'a b c d', 'e f g h'])
})

test('the bar reports a refused early paste outside Terminal 1', async ({ page }) => {
  const wasm = await openWithoutTerminal(page)
  await paste(page, 'x'.repeat(MIB + 1))
  await enter(page, `echo kept >>${LOG}`)
  wasm.release()
  await ready(page)
  await expect.poll(() => logged(page)).toEqual(['kept'])
  await expect(confirmBar(page, NOTICE)).toContainText(INPUT_QUEUE_FULL)
  expect(await screen(page)).not.toContain(INPUT_QUEUE_FULL)
})

test('a character typed with AltGraph before there is a terminal arrives as typed', async ({
  page,
}) => {
  const wasm = await openWithoutTerminal(page)
  await page.keyboard.type('echo a')
  await altGraph(page, '@', 'KeyQ')
  await enter(page, `b >>${LOG}`)
  wasm.release()
  await ready(page)
  await expect.poll(() => logged(page)).toEqual(['a@b'])
})

test('before there is a terminal, Tab and Shift+Tab move on', async ({ page }) => {
  const wasm = await openWithoutTerminal(page)
  const field = await page.evaluateHandle(() => document.activeElement!)
  expect(await field.evaluate((element) => element.tagName)).toBe('TEXTAREA')
  const tabs = await page.evaluateHandle(() => {
    const prevented: boolean[] = []
    globalThis.addEventListener('keydown', (event: KeyboardEvent) => {
      if (event.key === 'Tab') prevented.push(event.defaultPrevented)
    })
    return prevented
  })
  await page.keyboard.press('Tab')
  await field.evaluate((element) => (element as HTMLElement).focus())
  await page.keyboard.press('Shift+Tab')
  expect(await tabs.jsonValue()).toEqual([false, false])
  wasm.release()
})

test.describe('during cold follower and IME boot', () => {
  test.use({ workspaceProfile: WorkspaceProfile.Cold })

  test('a follower drops waiting input and runs live input once across takeover', async ({
    page,
  }) => {
    const boot = await openBooting(page, ShellMode.Console)
    let other: Page
    try {
      other = await follower(page, shellUrl('/', ShellMode.Console))
      await expect.poll(async () => (await sessionState(other)).wait).toBe(Wait.Leader)
      await expect(confirmBar(other, RecoveryBanner.Following)).toBeVisible()
      await enter(other, `echo stale >>${LOG}`)
    } finally {
      boot.release()
    }
    await ready(page)
    await mirrorReady(other)
    await expect(confirmBar(other, RecoveryBanner.Following)).toBeHidden()
    const pid = await shellPid(page)
    await expect.poll(() => screen(other)).toContain(`shell=${pid}\n~\n❯`)
    await command(other, `echo live-$$ >>${LOG}`)
    expect(await logged(page)).toEqual([`live-${pid}`])
    const leader = await current(page)
    expect(await leader.evaluate((s) => s.checkpoint())).toMatchObject({ ok: true })
    await page.close()
    await ready(other)
    await command(other, `echo fresh >>${LOG}`)
    expect(await logged(other)).toEqual([`live-${pid}`, 'fresh'])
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
    await expect.poll(() => screen(page), { timeout: 60_000 }).toMatch(/~\n❯ echo word$/)
    await enter(page, ` >>${LOG}`)
    await expect.poll(() => logged(page)).toEqual(['word'])
  })
})

test.describe('on a phone during cold boot', () => {
  test.use({
    hasTouch: true,
    viewport: { width: 390, height: 844 },
    workspaceProfile: WorkspaceProfile.Cold,
  })

  test('no soft key is lost while the stage gives way to Terminal 1', async ({ page }) => {
    await typeWithoutBreak(page, (letter) => softType(page, letter))
  })

  test('the soft keyboard types into Terminal 1 before it opens', async ({ page }) => {
    const boot = await openBooting(page, ShellMode.Desktop)
    await softType(page, 'echo soft')
    const release = await holdTerminals(page)
    boot.release()
    await expect.poll(() => phase(page), { timeout: 60_000 }).toBe(Phase.Ready)
    await softType(page, ` >>${LOG}`)
    await page.keyboard.press('Enter')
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

test.describe('on a phone', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } })

  test('a soft keyboard treats the early field as it does a terminal', async ({ page }) => {
    const wasm = await openWithoutTerminal(page)
    const asked = () =>
      page.evaluate(() => {
        const field = document.activeElement as HTMLTextAreaElement
        return {
          capitals: field.getAttribute('autocapitalize'),
          correction: field.getAttribute('autocorrect'),
          completion: field.autocomplete,
          spelling: field.spellcheck,
          textSize: getComputedStyle(field).fontSize,
        }
      })
    const early = await asked()
    wasm.release()
    await ready(page)
    expect(early).toEqual(await asked())
  })

  test('a soft delete and a soft Return before there is a terminal act as their keys', async ({
    page,
  }) => {
    const wasm = await openWithoutTerminal(page)
    await softType(page, 'echo softx')
    await softEdit(page, 'deleteContentBackward')
    await softType(page, ` >>${LOG}`)
    await softEdit(page, 'insertLineBreak')
    await softType(page, `echo ZMARK >>${LOG}`)
    await softEdit(page, 'insertLineBreak')
    wasm.release()
    await ready(page)
    await expect.poll(() => logged(page)).toEqual(['soft', 'ZMARK'])
  })
})
