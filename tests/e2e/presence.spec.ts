import { expect, type Page } from '@playwright/test'
import { cat, command, runShellCapture, screen, submit } from './console'
import { WORKSPACE } from '../../src/session/storage'
import { Phase, Wait } from '../../src/session/state'
import { LiveConfirm, NOTICE, RecoveryBanner } from '../../src/ui/recovery'
import { ShellMode } from '../../src/shell-mode'
import { FIRST_TERMINAL, openDesktop, windowFrame } from './desktop'
import { navigate } from './navigation'
import {
  confirmBar,
  current,
  follower,
  halted,
  loaded,
  mirrorReady,
  open,
  phase,
  ready,
  sessionState,
  shellUrl,
  test,
} from './workspace'

const PID = /^(\d+)$/m
const LifecycleState = { Frozen: 'frozen', Active: 'active' } as const
/** The Web Lock that keeps the workspace's storage to one disk Worker. */
const WORKSPACE_LOCK = `volume:${WORKSPACE}`
/** Every disk Worker holds one of these too. The runtime takes the storage from a holder without it. */
const WORKER_LOCK = 'disk:quiet'
/** A same-origin page that does not boot Waffle OS. */
const QUIET_PAGE = '/notices/ghostty-webgpu/LICENSE.txt'
const RESTARTED = 'Waffle OS restarted here from the saved disk.'
const FOLLOWING = 'Waffle OS is running in another tab.'

test.describe.configure({ timeout: 180_000 })

async function running(page: Page, pid: string) {
  const { stdout } = await runShellCapture(page, `kill -0 ${pid} && echo alive`)
  return stdout.includes('alive')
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

  const other = await follower(page, shellUrl('/', ShellMode.Desktop))
  await mirrorReady(other)
  // Desktop mode shows every shell in a window, the one of a Console tab too.
  await expect(other.locator('.wos-win')).toHaveCount(1)
  await expect(other.locator('#console')).toBeHidden()
  await submit(other, 'reset')
  const prompt = confirmBar(page, LiveConfirm.Reset)
  await expect(prompt).toBeVisible()
  await expect(confirmBar(other, LiveConfirm.Reset)).toBeHidden()
  await other.keyboard.press('Enter')
  await expect(prompt).toBeVisible()
  await prompt.getByRole('button', { name: 'Cancel' }).click()
  await expect.poll(() => screen(other)).toMatch(/~ ✗$/)

  await other.reload()
  await loaded(other)
  await mirrorReady(other)
  await command(other, `kill -0 ${pid} && echo survived`, 'survived')
  await other.close()
  expect(await sessionState(page)).toMatchObject({ phase: Phase.Ready, bootId })
  expect(await running(page, pid)).toBe(true)
})

test('one of two followers restarts from the saved disk and the other rejoins it', async ({
  page,
}) => {
  await open(page)
  await command(page, 'echo from-leader > ~/leader-note')
  // Closing a tab does not wait for storage; the follower boots from the last checkpoint.
  const leader = await current(page)
  expect(await leader.evaluate((s) => s.checkpoint())).toMatchObject({ ok: true })
  const first = await follower(page, shellUrl('/', ShellMode.Console))
  const second = await follower(page, shellUrl('/', ShellMode.Console))
  await mirrorReady(first)
  await mirrorReady(second)
  await cat(page)
  await submit(first, 'from-first')
  await expect.poll(() => screen(second)).toMatch(/from-first\nfrom-first$/)
  await second.keyboard.press('Control+c')
  await expect.poll(() => screen(first)).toMatch(/from-first\nfrom-first[\s\S]*~ ✗$/)

  await page.close()
  const phases = () => Promise.all([phase(first), phase(second)])
  await expect
    .poll(async () => (await phases()).toSorted(), { timeout: 60_000 })
    .toEqual([Phase.Ready, Phase.Following].toSorted())
  const [other, copy] = (await phase(first)) === Phase.Ready ? [first, second] : [second, first]
  await expect(other.getByRole('status')).toContainText(RESTARTED, {
    timeout: 60_000,
  })
  await ready(other)
  expect(await sessionState(other)).toMatchObject({
    phase: Phase.Ready,
    message: RESTARTED,
  })
  await expect(confirmBar(other, NOTICE).getByText(RESTARTED, { exact: true })).toBeVisible()
  await expect(other.locator('#console textarea')).toBeFocused()
  await command(other, 'cat ~/leader-note', 'from-leader')
  await mirrorReady(copy)
  await expect.poll(() => screen(copy)).toContain('from-leader\n\n~ ❯')
  await expect(confirmBar(copy, NOTICE)).toBeHidden()
  await expect(copy.locator('#console textarea')).toBeFocused()
  await command(copy, 'echo rejoined', 'rejoined')
  await expect.poll(() => screen(other)).toContain('rejoined\n\n~ ❯')
})

test('a following tab shows a notice with nothing to act on, then boots once the leader closes', async ({
  page,
}) => {
  // Desktop stays up after its last terminal closes.
  await openDesktop(page)
  await windowFrame(page, FIRST_TERMINAL).getByRole('button', { name: 'Close window' }).click()
  await expect(page.getByRole('status')).toHaveText('Shell ended')
  const leader = await current(page)
  expect(await leader.evaluate((s) => s.checkpoint())).toMatchObject({ ok: true })
  const other = await follower(page, shellUrl('/', ShellMode.Console))
  const notice = confirmBar(other, RecoveryBanner.Following)
  await expect(notice).toBeVisible()
  await expect(notice).toContainText(FOLLOWING)
  await expect(notice).toContainText('It starts here when the workspace is available.')
  await expect(notice.getByRole('button')).toHaveCount(0)
  await expect(other.getByRole('status')).toHaveText(FOLLOWING)
  // A notice, not a failure: no error title, and focus stays where it was.
  await expect(other).toHaveTitle('Waffle OS')
  expect(await notice.evaluate((bar) => bar.contains(document.activeElement))).toBe(false)

  await page.close()
  await ready(other)
  // The restart notice replaces the following notice.
  await expect(confirmBar(other, NOTICE)).toContainText(RESTARTED)
  await expect(notice).toBeHidden()
  await command(other, 'echo took-over', 'took-over')
})

test('powering off the leader hands Waffle OS to the follower', async ({ page }) => {
  await open(page)
  await command(page, 'echo saved > ~/handoff')
  const other = await follower(page)
  await mirrorReady(other)

  await submit(page, 'poweroff')
  await halted(page)
  await ready(other)
  expect(await sessionState(other)).toMatchObject({
    phase: Phase.Ready,
    message: RESTARTED,
  })
  const notice = confirmBar(other, NOTICE)
  await expect(notice.getByText(RESTARTED, { exact: true })).toBeVisible()
  await command(other, 'cat ~/handoff', 'saved')
  await notice.getByRole('button', { name: 'Dismiss' }).click()
  await expect(notice).toBeHidden()
  await halted(page)
})

test('a page that holds the storage without answering shows as a suspended leader', async ({
  page,
}) => {
  await navigate(page, QUIET_PAGE)
  const release = await page.evaluateHandle(
    async ([worker, workspace]) => {
      const held = Promise.withResolvers<void>()
      const stop = Promise.withResolvers<void>()
      const done = navigator.locks.request(worker, () =>
        navigator.locks.request(workspace, async () => {
          held.resolve()
          await stop.promise
        }),
      )
      await held.promise
      return () => {
        stop.resolve()
        return done
      }
    },
    [WORKER_LOCK, WORKSPACE_LOCK] as const,
  )

  const other = await page.context().newPage()
  await navigate(other, '/')
  await loaded(other)
  await expect
    .poll(async () => (await sessionState(other)).wait, { timeout: 60_000 })
    .toBe(Wait.SuspendedLeader)
  expect(await phase(other)).toBe(Phase.Booting)

  await release.evaluate((stop) => stop())
  await ready(other)
  expect((await sessionState(other)).wait).toBeUndefined()
})

// Chromium's DevTools freeze stops a page's timers but still delivers its BroadcastChannel
// messages, so a frozen leader answers a new page's probe. The suspended-leader wait, where a
// starting page finds the storage held by a page that never answered, is the test above.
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
  await mirrorReady(other)
  await command(other, 'echo resumed', 'resumed')
  await expect.poll(() => screen(page)).toContain('resumed\n\n~ ❯')
  await cdp.detach()
})
