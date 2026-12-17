import { expect, type BrowserContext, type Page } from '@playwright/test'
import { RuntimeStartupStage } from '@waffle-os/runtime'
import { PresenceRole } from '@waffle-os/runtime/workspaces'
import { command, submit } from './console'
import { Phase } from '../../src/session/state'
import { BOOT_NOTICE, RecoveryBanner } from '../../src/ui/recovery'
import { ShellMode } from '../../src/wm'
import { closeSession, confirmBar, current, halted, open, ready, test } from './workspace'

const SUPERSEDED = 'Waffle OS ran in another tab; restarted from its saved disk.'
const SECOND_FILE = '/home/user/written-by-second-tab'
const SECOND_TEXT = 'second tab'
// Desktop engines resolve the default `auto` policy to never parking, so these tests ask for it.
const PARK_ON_HIDDEN = 'hidden' as const
const Visibility = { Hidden: 'hidden', Visible: 'visible' } as const
const Outcome = { Closed: 'closed', Hung: 'hung' } as const
/** Generous: a close held by the parked disk never settles at all. */
const CLOSE_CAP_MS = 30_000
/** A park that has not finished by now gave up. */
const PARK_ATTEMPT_MS = 15_000
const PARK_CAP_MS = 90_000
type Visibility = (typeof Visibility)[keyof typeof Visibility]
/** Reported from inside `createRuntime`. */
const OPENING_STAGE = RuntimeStartupStage.Opening
const SHELL_LOG = '__shellLog'
const OPENING_EVENT = 'test:storage-opening'

/** Every shell a session can become ready in. */
const SHELLS = [
  { name: 'Console mode', mode: ShellMode.Console, use: {} },
  { name: 'Desktop mode', mode: ShellMode.Desktop, use: {} },
  {
    name: 'Desktop mode on a phone',
    mode: ShellMode.Desktop,
    use: { viewport: { width: 390, height: 844 }, hasTouch: true },
  },
] as const

test.describe.configure({ timeout: 180_000 })

/** Reboot the page's session with runtimes that park whenever the page is hidden. */
async function parkWhenHidden(page: Page) {
  const session = await current(page)
  await session.evaluate((s, park) => {
    const create = s.platform.createRuntime
    s.platform.createRuntime = (options) =>
      create({ ...options, workspaceOwnership: { ...options.workspaceOwnership, park } })
  }, PARK_ON_HIDDEN)
  // `exit` closes only its own window in Desktop mode; this ends the session in every mode.
  await submit(page, 'poweroff')
  await halted(page)
  await page.keyboard.press('Enter')
  await ready(page)
}

/** Emulate the page going to the background or coming back, as a tab switch reports it. */
async function setVisibility(page: Page, visibility: Visibility) {
  await page.evaluate(
    ({ value, hidden }) => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value })
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => value === hidden })
      document.dispatchEvent(new Event('visibilitychange'))
    },
    { value: visibility, hidden: Visibility.Hidden },
  )
}

/**
 * Hide the page until it parks. A park gives up when a busy disk cannot commit within its budget,
 * and packages still install after the prompt, so the page may have to come back and hide again.
 */
async function park(page: Page) {
  await expect(async () => {
    await setVisibility(page, Visibility.Visible)
    await setVisibility(page, Visibility.Hidden)
    await expect
      .poll(async () => (await sessionState(page)).parked, { timeout: PARK_ATTEMPT_MS })
      .toBe(true)
  }).toPass({ timeout: PARK_CAP_MS })
}

/** Hide the page, once, as the next runtime's filesystem starts to open. */
async function hideWhileOpening(page: Page) {
  await page.evaluate(
    ({ event, hidden }) => {
      const hide = () => {
        Object.defineProperty(document, 'visibilityState', {
          configurable: true,
          get: () => hidden,
        })
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
        document.dispatchEvent(new Event('visibilitychange'))
      }
      window.addEventListener(event, hide, { once: true })
    },
    { event: OPENING_EVENT, hidden: Visibility.Hidden },
  )
  const session = await current(page)
  await session.evaluate(
    (s, { event, opening }) => {
      const create = s.platform.createRuntime
      s.platform.createRuntime = (options) => {
        const onStartupStage: typeof options.onStartupStage = (stage, detail) => {
          if (stage === opening) window.dispatchEvent(new Event(event))
          options.onStartupStage?.(stage, detail)
        }
        return create({ ...options, onStartupStage })
      }
    },
    { event: OPENING_EVENT, opening: OPENING_STAGE },
  )
}

async function sessionState(page: Page) {
  const session = await current(page)
  return session.evaluate(({ state }) => ({
    phase: state.phase,
    parked: state.parked,
    bootId: state.bootId,
    message: state.message,
  }))
}

/** Log every status text and every banner the page shows, from before it loads. */
async function recordShell(context: BrowserContext) {
  await context.addInitScript((key) => {
    const seen: string[] = []
    Reflect.set(window, key, seen)
    const note = (entry: string) => {
      if (seen.at(-1) !== entry) seen.push(entry)
    }
    new MutationObserver(() => {
      const status = document.querySelector('[role="status"]')
      if (status) note(`status: ${status.textContent ?? ''}`)
      const bar = document.querySelector<HTMLElement>('[role="alertdialog"]')
      if (bar && !bar.hidden) note(`banner ${bar.dataset.confirmId}: ${bar.textContent ?? ''}`)
    }).observe(document, { subtree: true, childList: true, characterData: true, attributes: true })
  }, SHELL_LOG)
}

function shellLog(page: Page) {
  return page.evaluate((key) => (Reflect.get(window, key) as string[]).splice(0), SHELL_LOG)
}

test('a page hidden while its storage opens shows no failure and boots once shown', async ({
  context,
  page,
}) => {
  await recordShell(context)
  await open(page)
  await parkWhenHidden(page)
  await hideWhileOpening(page)
  await closeSession(page)
  await shellLog(page)
  await page.keyboard.press('Enter')

  // The abandoned start let its runtime go, and presence waits for the page to be shown.
  const session = await current(page)
  await expect
    .poll(() =>
      session.evaluate(
        (s, hidden) =>
          document.visibilityState === hidden &&
          !Reflect.get(s, 'runtime') &&
          Reflect.get(s, 'membership')?.state.role,
        Visibility.Hidden,
      ),
    )
    .toBe(PresenceRole.Joining)
  expect((await sessionState(page)).phase).toBe(Phase.Booting)

  await setVisibility(page, Visibility.Visible)
  await ready(page)
  const log = await shellLog(page)
  expect(log.filter((entry) => entry.startsWith(`banner ${RecoveryBanner.Error}`))).toEqual([])
  expect(log.join('\n')).not.toMatch(/abandoned|failed/i)
  await command(page, 'echo shown', 'shown')
})

test('a hidden page parks and resumes in place with the same boot', async ({ page }) => {
  await open(page)
  await parkWhenHidden(page)
  await command(page, 'echo before > ~/park-note')
  const { bootId } = await sessionState(page)

  await park(page)
  expect(await sessionState(page)).toMatchObject({ phase: Phase.Ready, bootId })

  await setVisibility(page, Visibility.Visible)
  await expect.poll(async () => (await sessionState(page)).parked).toBe(false)
  expect(await sessionState(page)).toMatchObject({ phase: Phase.Ready, bootId })
  await command(page, 'cat ~/park-note', 'before')
})

/** Park `page`, then boot the workspace in a second tab that writes it and closes. */
async function runInAnotherTab(page: Page) {
  await park(page)

  // The parked page holds no lock, so a second tab boots and writes the workspace.
  const second = await page.context().newPage()
  await open(second)
  const successor = await current(second)
  await successor.evaluate(
    async (s, { path, text }) => {
      await s.runtime.filesystem.writeFile(path, text)
      const saved = await s.checkpoint()
      if (!saved.ok) throw new Error(saved.error)
    },
    { path: SECOND_FILE, text: SECOND_TEXT },
  )
  await second.close()
}

for (const { name, mode, use } of SHELLS) {
  test.describe(name, () => {
    test.use(use)

    test('a parked page another tab wrote reboots from the saved disk and says so', async ({
      page,
    }) => {
      await open(page, '/', mode)
      await parkWhenHidden(page)
      const { bootId } = await sessionState(page)
      await runInAnotherTab(page)

      await setVisibility(page, Visibility.Visible)
      // The status line is behind the window title by now: the notice is what the user sees.
      const notice = confirmBar(page, BOOT_NOTICE)
      await expect(notice.getByText(SUPERSEDED)).toBeInViewport({ ratio: 1, timeout: 60_000 })
      await ready(page)
      const rebooted = await sessionState(page)
      expect(rebooted).toMatchObject({ phase: Phase.Ready, message: SUPERSEDED, parked: false })
      expect(rebooted.bootId).not.toBe(bootId)
      const session = await current(page)
      expect(
        await session.evaluate((s, path) => s.runtime.filesystem.readText(path), SECOND_FILE),
      ).toBe(SECOND_TEXT)

      // It leaves the keyboard with the shell, and stays until it is dismissed.
      await command(page, 'echo typed', 'typed')
      await expect(notice).toBeVisible()
      await notice.getByRole('button', { name: 'Dismiss' }).click()
      await expect(notice).toBeHidden()
      await command(page, 'echo after', 'after')

      // Parking and resuming publishes Ready again for the same boot: it stays dismissed.
      await park(page)
      await setVisibility(page, Visibility.Visible)
      await expect.poll(async () => (await sessionState(page)).parked).toBe(false)
      expect(await sessionState(page)).toMatchObject({
        bootId: rebooted.bootId,
        message: SUPERSEDED,
      })
      await command(page, 'echo resumed', 'resumed')
      await expect(notice).toBeHidden()
    })
  })
}

test('closing a parked page with work held at its disk ends that work, and the page boots again', async ({
  page,
}) => {
  await open(page)
  await parkWhenHidden(page)
  await park(page)

  const session = await current(page)
  const outcome = await session.evaluate(
    async (s, { path, capMs, outcomes }) => {
      void s.runtime.filesystem.writeFile(path, 'held').catch(() => {})
      void s.checkpoint()
      const closed = s.close().then(() => outcomes.Closed)
      const hung = new Promise<string>((resolve) => setTimeout(() => resolve(outcomes.Hung), capMs))
      return Promise.race([closed, hung])
    },
    { path: '/home/user/held-while-parked', capMs: CLOSE_CAP_MS, outcomes: Outcome },
  )
  expect(outcome).toBe(Outcome.Closed)
  expect((await sessionState(page)).phase).toBe(Phase.Closed)

  await setVisibility(page, Visibility.Visible)
  await page.keyboard.press('Enter')
  await ready(page)
  await command(page, 'echo back', 'back')
})
