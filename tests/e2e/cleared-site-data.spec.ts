import { expect, type BrowserContext, type Page } from '@playwright/test'
import { VfsErrorCode } from '@waffle-os/runtime'
import { CLEAR_SITE_DATA_METHOD, CLEAR_SITE_DATA_PATH } from '../../src/session/site-data-contract'
import { StorageRepair } from '../../src/session/site-data'
import { Phase, Remedy, type State } from '../../src/session/state'
import { park, parkWhenHidden, setVisibility, Visibility } from './visibility'
import {
  closeSession,
  confirmBar,
  current,
  follower,
  open,
  ready,
  shellUrl,
  test,
  volumePath,
} from './workspace'
import { ShellMode } from '../../src/wm'

const CLEARED = "The browser's data for this site was cleared."
const START_FRESH = 'Start fresh'
const ERROR_BANNER = 'error'
/** A page of the site that does not boot Waffle OS. */
const QUIET_PAGE = '/notices/runtime/LICENSE'
const OLD_FILE = '/home/user/from-before-the-clear'
const NEW_FILE = '/home/user/from-after-the-clear'
const CHROMIUM = 'chromium'
/** Everything the browser keeps for the site, as its settings offer to clear. */
const EVERY_TYPE = 'all'
/** Generous: broken storage answers only after 12 seconds, and a start may have to ask twice. */
const SETTLE_TIMEOUT_MS = 150_000
const FOCUS_INTERVAL_MS = 250
/** How long a clear goes on under a leader that nobody gives the focus. */
const UNNOTICED_MS = 2_000

test.describe.configure({ timeout: 300_000 })

async function settled(page: Page): Promise<Pick<State, 'phase' | 'code' | 'remedy' | 'message'>> {
  const session = await current(page)
  return session.evaluate(({ state: { phase, code, remedy, message } }) => ({
    phase,
    code,
    remedy,
    message,
  }))
}

/** The phase of a page that may be between two documents. */
async function phaseOf(page: Page): Promise<Phase | undefined> {
  return (await settled(page).catch(() => undefined))?.phase
}

async function save(page: Page, path: string, text: string) {
  const session = await current(page)
  await session.evaluate((s, file) => s.runtime.filesystem.writeFile(file.path, file.text), {
    path,
    text,
  })
  expect(await session.evaluate((s) => s.checkpoint())).toMatchObject({ ok: true })
}

async function readFile(page: Page, path: string): Promise<string | undefined> {
  const session = await current(page)
  return session.evaluate(
    (s, file) => s.runtime.filesystem.readText(file).catch(() => undefined),
    path,
  )
}

/** The user comes back from the browser's settings, which do not hide the page. */
function focus(page: Page) {
  return page.evaluate(() => void window.dispatchEvent(new Event('focus'))).catch(() => {})
}

/**
 * Clear everything the site stored, asked for from `page`. Only Chromium has a developer command;
 * a response header has the other engines do the same. Firefox finishes only once every page let
 * its files go, which `users` do when they get the focus.
 */
async function clearSite(context: BrowserContext, page: Page, users: readonly Page[] = []) {
  let cleared = false
  const clearing = clearOnce(context, page).finally(() => {
    cleared = true
  })
  while (!cleared && users.length > 0) {
    await Promise.all(users.map(focus))
    await Promise.race([clearing, new Promise((resolve) => setTimeout(resolve, FOCUS_INTERVAL_MS))])
  }
  await clearing
}

async function clearOnce(context: BrowserContext, page: Page) {
  if (await page.evaluate(() => 'userAgentData' in navigator)) {
    const cdp = await context.newCDPSession(page)
    const { origin } = new URL(page.url())
    await cdp.send('Storage.clearDataForOrigin', { origin, storageTypes: EVERY_TYPE })
    await cdp.detach()
    return
  }
  const status = await page.evaluate(
    async ({ path, method }) => (await fetch(path, { method })).status,
    { path: CLEAR_SITE_DATA_PATH, method: CLEAR_SITE_DATA_METHOD },
  )
  expect(status).toBe(200)
}

const startFresh = (page: Page) =>
  confirmBar(page, ERROR_BANNER).getByRole('button', { name: START_FRESH })

async function pressIfShown(page: Page) {
  const button = startFresh(page)
  if (await button.isVisible()) await button.click({ timeout: 5_000 }).catch(() => {})
}

/**
 * Press "Start fresh" wherever it shows until one page runs Waffle OS and every other follows it.
 * A clear that meets a busy Chromium page can break the site's storage; the same button repairs
 * that, so it may show once more after the page loaded again.
 */
async function settleByButton(pages: readonly Page[]): Promise<Page> {
  const expected = [Phase.Ready as Phase].concat(pages.slice(1).map(() => Phase.Following))
  await expect(async () => {
    for (const page of pages) await pressIfShown(page)
    const states = await Promise.all(pages.map((page) => settled(page).catch(() => undefined)))
    const phases = states.map((state) => state?.phase)
    expect(phases.toSorted(), JSON.stringify(states)).toEqual(expected.toSorted())
  }).toPass({ timeout: SETTLE_TIMEOUT_MS, intervals: [1_000] })
  const phases = await Promise.all(pages.map(phaseOf))
  const leader = pages[phases.indexOf(Phase.Ready)]!
  await ready(leader)
  return leader
}

/**
 * Press the first button of whatever banner shows until `page` runs Waffle OS, as a user would, and
 * say which ones that took.
 */
async function runAgain(page: Page): Promise<readonly string[]> {
  const button = confirmBar(page).getByRole('button').first()
  const pressed: string[] = []
  const press = async () => {
    const label = await button.innerText({ timeout: 5_000 })
    await button.click({ timeout: 5_000 })
    pressed.push(label)
  }
  await expect(async () => {
    if (await button.isVisible()) await press().catch(() => {})
    const state = await settled(page).catch(() => undefined)
    expect(state?.phase, JSON.stringify({ state, pressed })).toBe(Phase.Ready)
  }).toPass({ timeout: SETTLE_TIMEOUT_MS, intervals: [1_000] })
  await ready(page)
  return pressed
}

/** The workspace is new, takes a file, and still has it after a reload. */
async function expectUsable(page: Page, others: readonly Page[] = []) {
  expect(await readFile(page, OLD_FILE)).toBeUndefined()
  await save(page, NEW_FILE, 'kept')
  for (const other of others) await other.close()
  await page.reload()
  await ready(page)
  expect(await readFile(page, NEW_FILE)).toBe('kept')
}

async function expectCleared(page: Page) {
  const banner = confirmBar(page, ERROR_BANNER)
  await expect(banner).toContainText(CLEARED, { timeout: SETTLE_TIMEOUT_MS })
  await expect(startFresh(page)).toBeVisible()
  expect((await settled(page)).remedy).toBe(Remedy.StartFresh)
}

test('an open page says that its data was cleared, and its button starts a fresh workspace', async ({
  context,
  page,
}) => {
  await open(page)
  await save(page, OLD_FILE, 'old')
  await clearSite(context, page, [page])
  await focus(page)
  await expectCleared(page)
  await expectUsable(await settleByButton([page]))
})

test('a page in the background says so once the user comes back to it', async ({
  context,
  page,
}) => {
  await open(page)
  await save(page, OLD_FILE, 'old')
  const settings = await context.newPage()
  await settings.goto(QUIET_PAGE)
  await setVisibility(page, Visibility.Hidden)
  await clearSite(context, settings, [page])
  await setVisibility(page, Visibility.Visible)
  await focus(page)
  await expectCleared(page)
  await expectUsable(await settleByButton([page]))
})

test('a page whose storage was parked in the background says so once it is shown', async ({
  context,
  page,
}) => {
  await open(page)
  await parkWhenHidden(page)
  await save(page, OLD_FILE, 'old')
  const settings = await context.newPage()
  await settings.goto(QUIET_PAGE)
  await park(page)
  await clearSite(context, settings)
  await setVisibility(page, Visibility.Visible)
  await focus(page)
  await expectCleared(page)
  await expectUsable(await settleByButton([page]))
})

test('a page opened after the data was cleared with none open boots by itself', async ({
  context,
  page,
}) => {
  await open(page)
  await save(page, OLD_FILE, 'old')
  const settings = await context.newPage()
  await settings.goto(QUIET_PAGE)
  // Leaves no page of the site at work, so that nothing can meet the clear.
  await page.goto('about:blank')
  await clearSite(context, settings)
  await open(page)
  await expectUsable(page)
})

test('a page opened after the data was cleared under one that closed starts fresh', async ({
  context,
  page,
}) => {
  await open(page)
  await save(page, OLD_FILE, 'old')
  await clearSite(context, page, [page])
  const later = await context.newPage()
  await page.close()
  await later.goto(shellUrl('/', ShellMode.Console))
  await expectUsable(await settleByButton([later]))
})

test('of two open tabs one starts fresh and the other follows it', async ({ context, page }) => {
  await open(page)
  await save(page, OLD_FILE, 'old')
  const other = await follower(page)
  await clearSite(context, page, [page])
  await focus(page)
  // The follower has nothing to lose, so it loads again by itself and may start first.
  const leader = await settleByButton([page, other])
  await expectUsable(
    leader,
    [page, other].filter((tab) => tab !== leader),
  )
})

test('a follower whose leader closed before it noticed the clear gets a working shell', async ({
  context,
  page,
}) => {
  await open(page)
  await save(page, OLD_FILE, 'old')
  const other = await follower(page, shellUrl('/', ShellMode.Console))
  const settings = await context.newPage()
  await settings.goto(QUIET_PAGE)
  // Firefox holds the clear up until the leader is gone; the others are done well before that.
  const clearing = clearSite(context, settings)
  await Promise.race([clearing, new Promise((resolve) => setTimeout(resolve, UNNOTICED_MS))])
  await page.close()
  await clearing
  await runAgain(other)
  await expectUsable(other)
})

test('a page whose system was stopped before the clear runs one again', async ({
  context,
  page,
}) => {
  await open(page)
  await save(page, OLD_FILE, 'old')
  await closeSession(page)
  await clearSite(context, page)
  // Nobody told this page of the clear. If its own start cannot work, the next press must reload.
  const pressed = await runAgain(page)
  expect(pressed.length, pressed.join(', ')).toBeLessThanOrEqual(2)
  await expectUsable(page)
})

test.describe('storage that the clear left broken', () => {
  test.skip(({ browserName }) => browserName !== CHROMIUM, 'Only Chromium breaks this way')

  /**
   * Chromium's recipe for broken storage: one create through a directory handle from before a
   * clear of every storage type. A busy page makes such a call only now and then.
   */
  async function breakStorage(context: BrowserContext, page: Page) {
    const helper = await context.newPage()
    await helper.goto(QUIET_PAGE)
    const stale = await helper.evaluateHandle(
      async (path) => {
        let directory = await navigator.storage.getDirectory()
        for (const name of path) directory = await directory.getDirectoryHandle(name)
        return directory
      },
      await volumePath(helper),
    )
    await page.goto('about:blank')
    await clearSite(context, helper)
    const created = await stale.evaluate((directory) =>
      directory.getFileHandle('probe', { create: true }).then(
        () => 'created',
        (error: unknown) => (error as DOMException).name,
      ),
    )
    expect(created).toBe('NotFoundError')
    await helper.close()
  }

  async function expectBroken(page: Page) {
    await page.goto(shellUrl('/', ShellMode.Console))
    await expectCleared(page)
    expect((await settled(page)).code).toBe(VfsErrorCode.StorageRestartRequired)
  }

  test('is repaired by the button, once the server clears it', async ({ context, page }) => {
    await open(page)
    await save(page, OLD_FILE, 'old')
    await breakStorage(context, page)
    await expectBroken(page)

    const route = `**${CLEAR_SITE_DATA_PATH}`
    await page.route(route, (request) => request.fulfill({ status: 404 }))
    await startFresh(page).click()
    await expect(confirmBar(page, ERROR_BANNER)).toContainText("in the browser's settings", {
      timeout: SETTLE_TIMEOUT_MS,
    })
    await expectCleared(page)
    await page.unroute(route)

    // The banner holds the focus, so Enter presses its button.
    await page.keyboard.press('Enter')
    await ready(page)
    await expectUsable(page)
  })

  test('is cleared once when two tabs press, and never under the workspace that followed', async ({
    context,
    page,
  }) => {
    await open(page)
    await save(page, OLD_FILE, 'old')
    await breakStorage(context, page)
    const [second, late] = [await context.newPage(), await context.newPage()]
    let requests = 0
    context.on('request', (request) => {
      if (request.url().endsWith(CLEAR_SITE_DATA_PATH)) requests++
    })
    for (const tab of [page, second, late]) await expectBroken(tab)

    await Promise.all([startFresh(page).click(), startFresh(second).click()])
    const leader = await settleByButton([page, second])
    expect(requests).toBe(1)
    await save(leader, NEW_FILE, 'kept')

    // This tab still shows the failure from before the repair.
    await startFresh(late).click()
    await expect.poll(() => phaseOf(late), { timeout: SETTLE_TIMEOUT_MS }).toBe(Phase.Following)
    expect(requests).toBe(1)
    await leader.reload()
    const last = await settleByButton([page, second, late])
    expect(await readFile(last, NEW_FILE)).toBe('kept')
  })
})

test('storage that works is never cleared, whether or not another tab runs on it', async ({
  context,
  page,
}) => {
  await open(page)
  await save(page, NEW_FILE, 'kept')
  const other = await follower(page, shellUrl('/', ShellMode.Console))
  let requests = 0
  context.on('request', (request) => {
    if (request.url().endsWith(CLEAR_SITE_DATA_PATH)) requests++
  })
  // What "Start fresh" does in a tab whose starts wrongly reported broken storage.
  const repair = async () =>
    (await current(other)).evaluate((session) =>
      session['platform'].site.repairStorage(new AbortController().signal),
    )
  expect(await repair()).toBe(StorageRepair.Working)
  await page.close()
  await ready(other)
  expect(await repair()).toBe(StorageRepair.Working)
  expect(requests).toBe(0)
  await other.reload()
  await ready(other)
  expect(await readFile(other, NEW_FILE)).toBe('kept')
})

test('no other site can have the data cleared', async ({ context, page, baseURL }) => {
  await open(page)
  await save(page, NEW_FILE, 'kept')
  const target = `${baseURL}${CLEAR_SITE_DATA_PATH}`
  // The same server under another name is another site.
  const elsewhere = baseURL!.replace('127.0.0.1', 'localhost')
  const attacker = await context.newPage()
  await attacker.goto(elsewhere + QUIET_PAGE)
  await attacker.evaluate(async (url) => {
    await fetch(url, { method: 'POST', mode: 'no-cors', credentials: 'include' }).catch(() => {})
    await fetch(url, { mode: 'no-cors' }).catch(() => {})
  }, target)
  const answer = attacker.waitForResponse(target)
  await attacker.evaluate((url) => {
    const form = document.createElement('form')
    form.method = 'post'
    form.action = url
    ;(document.body ?? document.documentElement).append(form)
    form.submit()
  }, target)
  expect((await answer).status()).toBe(403)
  const link = await context.newPage()
  expect((await link.goto(target))?.status()).toBe(405)

  await focus(page)
  await page.reload()
  await ready(page)
  expect(await readFile(page, NEW_FILE)).toBe('kept')
})
