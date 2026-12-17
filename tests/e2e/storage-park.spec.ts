import { expect, type Page } from '@playwright/test'
import { command } from './console'
import { Phase } from '../../src/session/state'
import { closeSession, current, open, ready, test } from './workspace'

const SUPERSEDED = 'Waffle OS ran in another tab; restarted from its saved disk.'
const SECOND_FILE = '/home/user/written-by-second-tab'
const SECOND_TEXT = 'second tab'
// Desktop engines resolve the default `auto` policy to never parking, so these tests ask for it.
const PARK_ON_HIDDEN = 'hidden' as const
const Visibility = { Hidden: 'hidden', Visible: 'visible' } as const
const Outcome = { Closed: 'closed', Hung: 'hung' } as const
/** Generous: a close held by the parked disk never settles at all. */
const CLOSE_CAP_MS = 30_000
type Visibility = (typeof Visibility)[keyof typeof Visibility]

test.describe.configure({ timeout: 180_000 })

/** Reboot the page's session with runtimes that park whenever the page is hidden. */
async function parkWhenHidden(page: Page) {
  const session = await current(page)
  await session.evaluate((s, park) => {
    const create = s.platform.createRuntime
    s.platform.createRuntime = (options) =>
      create({ ...options, workspaceOwnership: { ...options.workspaceOwnership, park } })
  }, PARK_ON_HIDDEN)
  await closeSession(page)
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

async function sessionState(page: Page) {
  const session = await current(page)
  return session.evaluate(({ state }) => ({
    phase: state.phase,
    parked: state.parked,
    bootId: state.bootId,
    message: state.message,
  }))
}

test('a hidden page parks and resumes in place with the same boot', async ({ page }) => {
  await open(page)
  await parkWhenHidden(page)
  await command(page, 'echo before > ~/park-note')
  const { bootId } = await sessionState(page)

  await setVisibility(page, Visibility.Hidden)
  await expect.poll(async () => (await sessionState(page)).parked).toBe(true)
  expect(await sessionState(page)).toMatchObject({ phase: Phase.Ready, bootId })

  await setVisibility(page, Visibility.Visible)
  await expect.poll(async () => (await sessionState(page)).parked).toBe(false)
  expect(await sessionState(page)).toMatchObject({ phase: Phase.Ready, bootId })
  await command(page, 'cat ~/park-note', 'before')
})

test('a parked page another tab wrote reboots from the saved disk and says so', async ({
  page,
}) => {
  await open(page)
  await parkWhenHidden(page)
  const { bootId } = await sessionState(page)

  await setVisibility(page, Visibility.Hidden)
  await expect.poll(async () => (await sessionState(page)).parked).toBe(true)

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

  await setVisibility(page, Visibility.Visible)
  await expect(page.getByRole('status')).toContainText(SUPERSEDED, { timeout: 60_000 })
  await ready(page)
  const rebooted = await sessionState(page)
  expect(rebooted).toMatchObject({ phase: Phase.Ready, message: SUPERSEDED, parked: false })
  expect(rebooted.bootId).not.toBe(bootId)
  const session = await current(page)
  expect(
    await session.evaluate((s, path) => s.runtime.filesystem.readText(path), SECOND_FILE),
  ).toBe(SECOND_TEXT)
})

test('closing a parked page with work held at its disk ends that work, and the page boots again', async ({
  page,
}) => {
  await open(page)
  await parkWhenHidden(page)
  await setVisibility(page, Visibility.Hidden)
  await expect.poll(async () => (await sessionState(page)).parked).toBe(true)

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
