import { expect, type Page } from '@playwright/test'
import { command, screen, submit } from './console'
import { LEADER_CLOSED_MESSAGE } from '../../src/session/presence'
import { Phase, Wait } from '../../src/session/state'
import { current, open, ready, test } from './workspace'

const PID = /pid=(\d+)/
const LifecycleState = { Frozen: 'frozen', Active: 'active' } as const
// A starting page reports a suspended leader after 5 seconds of waiting on its storage.
const SUSPENDED_TIMEOUT_MS = 30_000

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

async function phase(page: Page) {
  return (await sessionState(page)).phase
}

async function follower(leader: Page) {
  const page = await leader.context().newPage()
  await page.goto('/')
  await expect.poll(() => phase(page), { timeout: 60_000 }).toBe(Phase.Following)
  return page
}

/** Start a long `sleep` in the leader's shell and return its pid. */
async function backgroundSleep(page: Page) {
  await submit(page, 'sleep 600 &')
  await command(page, 'echo pid=$!')
  const pid = (await screen(page)).match(PID)?.[1]
  expect(pid).toBeDefined()
  return pid!
}

test('a second page follows, and reloading it leaves the leader running', async ({ page }) => {
  await open(page)
  const pid = await backgroundSleep(page)
  const { bootId } = await sessionState(page)

  const other = await follower(page)
  expect(await sessionState(other)).toMatchObject({ phase: Phase.Following })

  await other.reload()
  await expect.poll(() => phase(other), { timeout: 60_000 }).toBe(Phase.Following)
  expect(await sessionState(page)).toMatchObject({ phase: Phase.Ready, bootId })
  await command(page, `kill -0 ${pid} && echo alive`, 'alive')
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

test('a frozen leader shows as suspended to a new page, which follows once it resumes', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'Page.setWebLifecycleState is a Chromium DevTools call')
  await open(page)
  const { bootId } = await sessionState(page)
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Page.setWebLifecycleState', { state: LifecycleState.Frozen })

  const other = await page.context().newPage()
  await other.goto('/')
  await expect
    .poll(async () => (await sessionState(other)).wait, { timeout: SUSPENDED_TIMEOUT_MS })
    .toBe(Wait.SuspendedLeader)
  expect(await phase(other)).toBe(Phase.Booting)

  await cdp.send('Page.setWebLifecycleState', { state: LifecycleState.Active })
  await expect.poll(() => phase(other), { timeout: 60_000 }).toBe(Phase.Following)
  expect((await sessionState(other)).wait).not.toBe(Wait.SuspendedLeader)
  expect(await sessionState(page)).toMatchObject({ phase: Phase.Ready, bootId })
  await cdp.detach()
})
