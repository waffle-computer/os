import { expect, type Page } from '@playwright/test'
import { HaltReason, Phase } from '../../src/session/state'
import { NOTICE, RecoveryBanner } from '../../src/ui/recovery'
import { ShellMode } from '../../src/shell-mode'
import { command, runShellCapture, submit } from './console'
import {
  FIRST_TERMINAL,
  loadDesktopModule,
  openDesktop,
  openTerminalWindow,
  windowFrame,
} from './desktop'
import { desktopNotice, openSystemMenu, systemItem, task } from './desktop-controls'
import { aroundOpens, BOOT_PACKAGE, openWithoutTerminal } from './early'
import { holdAsset, waitForAsset } from './held-asset'
import { navigate } from './navigation'
import {
  confirmBar,
  current,
  loaded,
  phase,
  ready,
  screen,
  sessionState,
  shellUrl,
  test,
  visibleLines,
  waitForReboot,
  WorkspaceProfile,
  type Fixture,
} from './workspace'

const WELCOME = 'Welcome to Waffle OS'
const PROMPT = /~ ❯/g
const SHELL_ENDED = 'Shell ended'
const LOST_INIT = 'Init has lost its connection to the page. Reboot to open new terminals.'

test.describe.configure({ timeout: 180_000 })

const status = (page: Page) => page.getByRole('status')
const log = (page: Page) => page.locator('.wos-system-log')
const terminals = (page: Page) => page.locator('.wos-win')
const close = (page: Page, id: string) =>
  windowFrame(page, id).getByRole('button', { name: 'Close window' }).click()

/** Every login shell of the boot: the children of init that lead a session. */
async function loginShells(page: Page): Promise<readonly string[]> {
  const session = await current(page)
  return session.evaluate(async ({ runtime }) => {
    const { filesystem } = runtime
    const root = await filesystem.root('/proc')
    const decoder = new TextDecoder()
    const pids: string[] = []
    try {
      for await (const entries of root.readdir('.'))
        pids.push(...entries.map((entry) => decoder.decode(entry.name)))
    } finally {
      await root.close()
    }
    const shells: string[] = []
    for (const pid of pids.filter((name) => /^\d+$/.test(name))) {
      const stat = await filesystem.readText(`/proc/${pid}/stat`).catch(() => undefined)
      const [state, parent, , leader] = stat?.slice(stat.lastIndexOf(') ') + 2).split(' ') ?? []
      if (parent === '1' && leader === pid && state !== 'Z') shells.push(pid)
    }
    return shells
  })
}

interface HostControl {
  setBootContext(context: unknown): void
  readonly lifecycleConn: unknown
  dropClient(connection: unknown): void
  readLifecycleLoop(connection: unknown): Promise<void>
}

/** Runs in the page before the boot: `answer` tells init its terminal, and `drop` cuts it off. */
function controlInit(session: Fixture) {
  const services = Reflect.get(session, 'services') as {
    bindHostControl(...args: unknown[]): Promise<HostControl>
  }
  const bind = services.bindHostControl.bind(services)
  const answered = Promise.withResolvers<void>()
  let loseReport = false
  const init = {
    answer: (dropBeforeReport: boolean) => {
      loseReport = dropBeforeReport
      answered.resolve()
    },
    drop: () => {},
  }
  services.bindHostControl = async (...args) => {
    services.bindHostControl = bind
    const control = await bind(...args)
    const setBootContext = control.setBootContext.bind(control)
    control.setBootContext = (context) =>
      void answered.promise.then(setBootContext.bind(null, context))
    init.drop = () => control.dropClient(control.lifecycleConn)
    // The registration reply has gone to init. Drop the connection before reading its first report.
    const read = control.readLifecycleLoop.bind(control)
    control.readLifecycleLoop = async (connection) => {
      if (loseReport) return control.dropClient(connection)
      return read(connection)
    }
    return control
  }
  return init
}

/** Opens Desktop mode, where init has no answer yet. */
async function openBeforeInit(page: Page) {
  const wasm = await openWithoutTerminal(page)
  await loaded(page)
  const session = await current(page)
  const init = await session.evaluateHandle(controlInit)
  const around = await aroundOpens(session)
  const adopted = await around.evaluateHandle((wrap) => {
    const first = Promise.withResolvers<string | undefined>()
    wrap(async (open, ...args) => {
      const port = await open(...args)
      first.resolve(port?.tty)
      return port
    })
    return () => first.promise
  })
  wasm.release()
  return {
    firstTty: () => adopted.evaluate((tty) => tty()),
    answer: (loseReport = false) => init.evaluate(({ answer }, lose) => answer(lose), loseReport),
    drop: () => init.evaluate(({ drop }) => drop()),
  }
}

/** The page answers init only once init stopped waiting and runs its shell on `/dev/console`. */
async function openWithoutInit(page: Page) {
  const init = await openBeforeInit(page)
  await expect(windowFrame(page, FIRST_TERMINAL)).toBeVisible({ timeout: 60_000 })
  await expect.poll(() => loginShells(page), { timeout: 60_000 }).toHaveLength(1)
  await init.answer()
  await ready(page)
}

/** Terminal 1 waits for its shell, and whoever asks for that is told nothing yet. */
async function expectStarting(page: Page) {
  await expect(windowFrame(page, FIRST_TERMINAL)).toBeVisible({ timeout: 60_000 })
  await expect(status(page)).toHaveText('Starting shell…')
  await expect(page.locator('.desktop-boot')).toHaveCount(0)
  await expect(page.locator('#console')).toBeHidden()
  const session = await current(page)
  const waiting = () =>
    session.evaluate((s) => Promise.race([s.firstShell!.ready, Promise.resolve('waiting')]))
  expect(await waiting()).toBe('waiting')
}

/** Terminal 1 has the welcome text, one prompt and the only shell of the boot. */
async function expectOneShell(page: Page) {
  await expect.poll(() => screen(page)).toContain(WELCOME)
  expect((await screen(page)).match(PROMPT)).toHaveLength(1)
  expect(await loginShells(page)).toHaveLength(1)
  await expect(terminals(page)).toHaveCount(1)
  await expect(windowFrame(page, FIRST_TERMINAL).locator('.ghostty-webgpu')).toBeVisible()
  await expect(task(page, 'Terminal')).toHaveAttribute('aria-current', 'true')
}

/** The last shell is gone, with its window, and the system runs on. */
async function expectNoShell(page: Page) {
  await expect(terminals(page)).toHaveCount(0)
  await expect(desktopNotice(page)).toBeVisible()
  await expect(desktopNotice(page)).toHaveText(SHELL_ENDED)
  await expect(task(page, 'Terminal')).toBeEnabled()
  await expect.poll(() => loginShells(page)).toEqual([])
  expect(await phase(page)).toBe(Phase.Ready)
}

test('a Desktop boot has one shell, and its window shows the welcome text and a clean prompt', async ({
  page,
}) => {
  await openDesktop(page)
  await expectOneShell(page)
  await expect(page.locator('#console')).toBeHidden()
  expect(await screen(page)).toContain(
    'Open apps from the command bar.\nBrowse your home in Files.\nWrite and run Bash or Python.\nRun pkg list to see programs.\nType status for system commands.\n\n~ ❯',
  )

  await submit(page, 'exit')
  await expectNoShell(page)

  await task(page, 'Terminal').click()
  await ready(page)
  expect(await loginShells(page)).toHaveLength(1)
  await command(page, 'echo next', 'next')
})

/** Boots with a startup file that runs until `open`, so that the first prompt waits for it. */
async function gatePrompt(page: Page, { fallback = false } = {}) {
  const gate = '/tmp/first-prompt'
  // Close the setup tab first so the held download belongs to a fresh navigation.
  const setup = fallback ? await page.context().newPage() : page
  await openDesktop(setup)
  const wait = `until [ -e ${gate} ]; do sleep 0.05; done`
  // Keep the primary screen behind more than the former 64 KiB replay limit.
  const alternate = String.raw`printf "before-choice\n\e[?1049h%*s\nwaiting-for-choice\n" 65536 ""`
  const startup = fallback ? `${alternate}; ${wait}; printf "\\e[?1049l"` : wait
  const { code } = await runShellCapture(setup, `printf '%s\\n' '${startup}' >~/.bashrc && sync`)
  expect(code).toBe(0)
  const session = await current(setup)
  expect(await session.evaluate((s) => s.checkpoint())).toMatchObject({ ok: true })
  if (fallback) {
    await setup.close()
    const init = await openBeforeInit(page)
    await expect(log(page)).toContainText('waiting-for-choice', { timeout: 60_000 })
    await init.answer()
    expect(await init.firstTty()).toBe('/dev/console')
    await expect.poll(() => screen(page)).toContain('waiting-for-choice')
  } else {
    await page.reload()
    await loaded(page)
  }
  await expect(windowFrame(page, FIRST_TERMINAL).locator('.ghostty-webgpu')).toBeVisible()
  return async () => {
    const live = await current(page)
    await live.evaluate(
      (s, path) => s.runtime.filesystem.writeFile(path, new Uint8Array(), { mode: 0o644 }),
      gate,
    )
  }
}

/** Bash looks up its terminal's size after each command. */
async function expectGuestSize(page: Page) {
  const { stdout } = await runShellCapture(page, 'echo $LINES')
  const rows = (await visibleLines(page)).length
  expect(Number(stdout)).toBe(rows)
}

test('resizing a window during startup leaves one clean prompt', async ({ page }) => {
  const open = await gatePrompt(page)
  for (const width of [900, 1100, 760]) await page.setViewportSize({ width, height: 640 })
  await open()
  await page.setViewportSize({ width: 1000, height: 700 })
  await ready(page)
  expect((await screen(page)).match(PROMPT)).toHaveLength(1)
  await command(page, 'echo sized', 'sized')
  await expectGuestSize(page)
})

for (const when of ['before its shell prompts', 'as soon as it is there']) {
  test(`Terminal 1 closed ${when} ends its shell and leaves a working system`, async ({ page }) => {
    if (when === 'before its shell prompts') await gatePrompt(page)
    else {
      await navigate(page, shellUrl('/', ShellMode.Desktop))
      await loaded(page)
    }
    await close(page, FIRST_TERMINAL)
    await expect(terminals(page)).toHaveCount(0)
    await expect(status(page)).toHaveText(SHELL_ENDED)
    await expect.poll(() => loginShells(page)).toEqual([])
    const session = await current(page)
    // Whoever waits for the first shell learns that no prompt will come.
    await session.evaluate((s) => s.firstShell?.ready)
    await session.evaluate((s) =>
      s.runtime.filesystem.writeFile('/tmp/first-prompt', new Uint8Array(), { mode: 0o644 }),
    )
    await page.keyboard.press('Alt+Shift+Enter')
    await ready(page)
    await command(page, 'echo works', 'works')
  })
}

test('a kernel panic closes the windows and shows the messages, the reason and Reboot', async ({
  page,
}) => {
  const desktop = await openDesktop(page)
  await openTerminalWindow(page, desktop)
  await expect(terminals(page)).toHaveCount(2)
  const { bootId } = await sessionState(page)
  const session = await current(page)
  await session.evaluate((s, reason) => {
    const crash = Reflect.get(s, 'finishGuestExit') as (reason: string, message: string) => void
    void crash.call(s, reason, 'Kernel panic: out of syrup')
  }, HaltReason.InitExited)
  const banner = confirmBar(page, RecoveryBanner.Halted)
  await expect(banner).toContainText('Kernel panic: out of syrup')
  await expect(terminals(page)).toHaveCount(0)
  await expect(log(page)).toBeVisible()
  await expect(log(page)).toContainText('waffle init: kernel')
  await banner.getByRole('button', { name: 'Reboot' }).click()
  await waitForReboot(page, bootId)
  await ready(page)
  await expectOneShell(page)
})

/** Powers off a Desktop, which leaves only the system's text on the stage. */
async function haltedLog(page: Page) {
  await openDesktop(page)
  await submit(page, 'poweroff')
  await expect(confirmBar(page, RecoveryBanner.Halted)).toBeVisible({ timeout: 30_000 })
  return log(page)
}

test('the text on the stage reads like a terminal, can be copied and is not announced', async ({
  page,
}) => {
  const text = await haltedLog(page)
  await expect(text).toContainText('waffle init: kernel')
  await expect(text).toHaveCSS('font-family', /^"?JetBrains Mono/)
  await expect(text.locator('xpath=ancestor-or-self::*[@aria-live or @role="log"]')).toHaveCount(0)

  // More than fits: the newest line stays in view.
  await page.setViewportSize({ width: 420, height: 400 })
  const session = await current(page)
  await session.evaluate(async (s) => {
    const lines = Array.from({ length: 60 }, (_, line) => `message ${line}\r\n`)
    for (const line of lines) await s.output!.write(new TextEncoder().encode(line))
  })
  await expect(text).toContainText('message 59')
  const seen = await text.evaluate((el) => {
    const range = document.createRange()
    range.selectNodeContents(el.querySelector('pre')!)
    const lines = range.getClientRects()
    const box = el.getBoundingClientRect()
    return {
      scrolls: el.scrollHeight > el.clientHeight,
      newest: lines[lines.length - 1]!.top < box.bottom,
      wide: el.scrollWidth > el.clientWidth,
    }
  })
  expect(seen).toEqual({ scrolls: true, newest: true, wide: false })

  const box = (await text.boundingBox())!
  await page.mouse.dblclick(box.x + 20, box.y + box.height - 40)
  expect(await page.evaluate(() => getSelection()!.toString().trim())).not.toBe('')
})

test('an error of the page shows in the bar while the windows cover the stage', async ({
  page,
}) => {
  await openDesktop(page)
  const session = await current(page)
  await session.evaluate((s) => {
    s.openExtraTerminal = () => Promise.reject(new Error('Too many terminals'))
  })
  await page.keyboard.press('Alt+Shift+Enter')
  await expect(confirmBar(page, NOTICE)).toContainText('Too many terminals')
  await expect(page.locator('#console')).toBeHidden()
  await command(page, 'echo typing', 'typing')
})

/** Delay the first window taking its terminal while the prepared display and log stay live. */
async function holdFirstView(page: Page) {
  const around = await aroundOpens(await current(page))
  const view = await around.evaluateHandle((wrap) => {
    const { promise: shown, resolve: show } = Promise.withResolvers<void>()
    wrap((open, ...args) => shown.then(() => open(...args)))
    return { show }
  })
  return () => view.evaluate(({ show }) => show())
}

test.describe('during cold boot', () => {
  test.use({ workspaceProfile: WorkspaceProfile.Cold })

  test('a prompt that is there before the view comes out whole at the size of the view', async ({
    page,
  }) => {
    const boot = await holdAsset(page, BOOT_PACKAGE)
    await navigate(page, shellUrl('/', ShellMode.Desktop))
    await waitForAsset(page, boot)
    const showView = await holdFirstView(page)
    boot.release()
    await expect.poll(() => phase(page), { timeout: 60_000 }).toBe(Phase.Ready)
    await expect.poll(() => loginShells(page)).toHaveLength(1)
    await expect(status(page)).toHaveText('Starting shell…')
    await showView()
    await ready(page)
    await expectOneShell(page)
    await expectGuestSize(page)
  })

  test('a boot that fails before a window shows its messages, the reason and Retry', async ({
    page,
  }) => {
    await page.route(BOOT_PACKAGE, (route) => route.fulfill({ status: 503 }))
    await navigate(page, shellUrl('/', ShellMode.Desktop))
    const retry = page.getByRole('alertdialog').getByRole('button', { name: 'Retry', exact: true })
    await expect(retry).toBeVisible({ timeout: 120_000 })
    await expect(terminals(page)).toHaveCount(0)
    await expect(log(page)).toBeVisible()
    expect(await phase(page)).toBe(Phase.Failed)
    await page.unroute(BOOT_PACKAGE)
    await retry.click()
    await ready(page)
    await expectOneShell(page)
  })
})

test.describe('init gave up on the page', () => {
  for (const end of ['exit', 'the close button']) {
    test(`Terminal 1 has the only shell, and ${end} ends just that one`, async ({ page }) => {
      await openWithoutInit(page)
      await expectOneShell(page)
      await expect.poll(() => screen(page)).toMatch(/waffle init: kernel/)
      await command(page, 'echo console', 'console')
      const { bootId } = await sessionState(page)

      if (end === 'exit') await submit(page, 'exit')
      else await close(page, FIRST_TERMINAL)
      await expectNoShell(page)
      // Init and the kernel run on. Only a reboot brings a shell back.
      expect((await sessionState(page)).bootId).toBe(bootId)
      await task(page, 'Terminal').click()
      await expect(confirmBar(page, NOTICE)).toContainText(LOST_INIT)
      await expect(terminals(page)).toHaveCount(0)

      await openSystemMenu(page)
      await systemItem(page, 'Reboot').click()
      await waitForReboot(page, bootId)
      await ready(page)
      await expectOneShell(page)
      const desktop = await loadDesktopModule(page)
      await openTerminalWindow(page, desktop)
      await command(page, 'echo second', 'second')
    })
  }

  test('a shell waiting for its first prompt is starting, and never ended', async ({ page }) => {
    const release = await gatePrompt(page, { fallback: true })
    await expectStarting(page)
    await release()
    await ready(page)
    await expectOneShell(page)
    await expect.poll(() => screen(page)).toMatch(/waffle init: kernel/)
    expect(await screen(page)).toContain('before-choice')
    expect(await screen(page)).not.toContain('waiting-for-choice')
    await command(page, 'echo console', 'console')
  })

  test('a second terminal is refused with the reason while the first one works on', async ({
    page,
  }) => {
    await openWithoutInit(page)
    await page.keyboard.press('Alt+Shift+Enter')
    await expect(confirmBar(page, NOTICE)).toContainText(LOST_INIT)
    await expect(terminals(page)).toHaveCount(1)
    await command(page, 'echo still', 'still')
  })
})

test('init lost before it reported leaves the shell where init started it', async ({ page }) => {
  const init = await openBeforeInit(page)
  await init.answer(true)
  await ready(page)
  await expectOneShell(page)
  // This is the terminal that the page named. The system's messages went elsewhere.
  expect(await screen(page)).not.toContain('waffle init: kernel')
  await expect(log(page)).toContainText('waffle init: kernel')
  await command(page, 'echo named', 'named')

  await submit(page, 'exit')
  await expectNoShell(page)
})

test('a window goes with its shell after init is lost', async ({ page }) => {
  const init = await openBeforeInit(page)
  await init.answer()
  await ready(page)
  await openTerminalWindow(page, await loadDesktopModule(page))
  await init.drop()
  for (const left of [1, 0]) {
    await submit(page, 'exit')
    await expect(terminals(page)).toHaveCount(left)
    await expect.poll(() => loginShells(page)).toHaveLength(left)
  }
  await expect(status(page)).toHaveText(SHELL_ENDED)
})

test.describe('on a phone', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } })

  test('a tap on the text of a halted system opens no keyboard, and the lines wrap', async ({
    page,
  }) => {
    const text = await haltedLog(page)
    const box = (await text.boundingBox())!
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2)
    const typing = await page.evaluate(() => document.activeElement?.matches('input, textarea'))
    expect(typing).toBe(false)
    expect(await text.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  })
})
