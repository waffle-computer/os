import { expect, type Page } from '@playwright/test'
import { command, runShellCapture } from './console'
import { LEADER_CLOSED_MESSAGE } from '../../src/session/presence'
import { Phase } from '../../src/session/state'
import { current, open, ready, test } from './workspace'

const PID = /^(\d+)$/m
const SESSION_MODULE = /\/assets\/browser-(?!workspace-disk-)/
const LifecycleState = { Frozen: 'frozen', Active: 'active' } as const

test.describe.configure({ timeout: 180_000 })

async function sessionState(page: Page) {
  const session = await current(page)
  return session.evaluate(({ state }) => ({
    phase: state.phase,
    wait: state.wait,
    bootId: state.bootId,
    message: state.message,
  }))
}

/** Wait until a freshly opened page has loaded the session module that `current` reads. */
async function loaded(page: Page) {
  await page.waitForFunction(
    (source) =>
      performance.getEntriesByType('resource').some((entry) => new RegExp(source).test(entry.name)),
    SESSION_MODULE.source,
    { timeout: 60_000 },
  )
}

async function running(page: Page, pid: string) {
  const { stdout } = await runShellCapture(page, `kill -0 ${pid} && echo alive`)
  return stdout.includes('alive')
}

async function phase(page: Page) {
  return (await sessionState(page)).phase
}

async function follower(leader: Page) {
  const page = await leader.context().newPage()
  await page.goto('/')
  await loaded(page)
  await expect.poll(() => phase(page), { timeout: 60_000 }).toBe(Phase.Following)
  return page
}

/** Start a long-lived Python sleep in the leader's shell once its programs are installed; return its pid. */
async function backgroundProcess(page: Page) {
  const session = await current(page)
  await expect
    .poll(
      () =>
        session.evaluate(async (s) => {
          const { installed, total, pending } = await s.status()
          return pending === 0 && installed === total
        }),
      { timeout: 120_000 },
    )
    .toBe(true)
  const { code, stdout } = await runShellCapture(
    page,
    `python3 -c 'import time; time.sleep(600)' & echo $!`,
  )
  expect(code).toBe(0)
  const pid = stdout.match(PID)?.[1]
  expect(pid).toBeDefined()
  expect(await running(page, pid!)).toBe(true)
  return pid!
}

test('a second page follows, and reloading it leaves the leader running', async ({ page }) => {
  await open(page)
  const pid = await backgroundProcess(page)
  const { bootId } = await sessionState(page)

  const other = await follower(page)
  expect(await sessionState(other)).toMatchObject({ phase: Phase.Following })

  await other.reload()
  await loaded(other)
  await expect.poll(() => phase(other), { timeout: 60_000 }).toBe(Phase.Following)
  expect(await sessionState(page)).toMatchObject({ phase: Phase.Ready, bootId })
  expect(await running(page, pid)).toBe(true)
})

test('closing the leader makes the follower boot from the saved disk and say so', async ({
  page,
}) => {
  await open(page)
  await command(page, 'echo from-leader > ~/leader-note')
  const other = await follower(page)

  await page.close()
  await expect(other.getByRole('status')).toContainText(LEADER_CLOSED_MESSAGE, {
    timeout: 60_000,
  })
  await ready(other)
  expect(await sessionState(other)).toMatchObject({
    phase: Phase.Ready,
    message: LEADER_CLOSED_MESSAGE,
  })
  await command(other, 'cat ~/leader-note', 'from-leader')
})

// Chromium's DevTools freeze stops a page's timers but still delivers its BroadcastChannel
// messages, so a frozen leader answers a new page's probe. The suspended-leader wait, where a
// starting page finds the storage held by a leader that never answered, is covered in unit tests.
test('a new page follows a frozen leader instead of starting over its storage', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'Page.setWebLifecycleState is a Chromium DevTools call')
  await open(page)
  const { bootId } = await sessionState(page)
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Page.setWebLifecycleState', { state: LifecycleState.Frozen })

  const other = await follower(page)
  expect((await sessionState(other)).wait).toBeUndefined()

  await cdp.send('Page.setWebLifecycleState', { state: LifecycleState.Active })
  expect(await sessionState(page)).toMatchObject({ phase: Phase.Ready, bootId })
  expect(await phase(other)).toBe(Phase.Following)
  await cdp.detach()
})
