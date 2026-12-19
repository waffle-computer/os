import { expect, type BrowserContext, type Page } from '@playwright/test'
import { VfsErrorCode } from '@waffle-os/runtime'
import { CLEAR_SITE_DATA_METHOD, CLEAR_SITE_DATA_PATH } from '../../src/session/site-data-contract'
import { ERASE_TICKET, StorageRepair } from '../../src/session/site-data'
import { Phase, Remedy, type State } from '../../src/session/state'
import { navigate } from './navigation'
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
const CANNOT_OPEN = "The browser can't open its storage for this site."
const START_FRESH = 'Start fresh'
const ERASE = 'Erase and start fresh'
const FILES_REMAIN = 'Files may still be there'
const BY_HAND = "in the browser's settings"
const ERROR_BANNER = 'error'
/** A page of the site that does not boot Waffle OS. */
const QUIET_PAGE = '/notices/ghostty-webgpu/LICENSE.txt'
const OLD_FILE = '/home/user/from-before-the-clear'
const NEW_FILE = '/home/user/from-after-the-clear'
const CHROMIUM = 'chromium'
/** Everything the browser keeps for the site, as its settings offer to clear. */
const EVERY_TYPE = 'all'
/** Only its files, so what it noted in localStorage stays. */
const ONLY_FILES = 'file_systems'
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
  return session.evaluate((s, file) => s.runtime.filesystem.readText(file), path)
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

async function clearOnce(context: BrowserContext, page: Page, types = EVERY_TYPE) {
  if (await page.evaluate(() => 'userAgentData' in navigator)) {
    const cdp = await context.newCDPSession(page)
    const { origin } = new URL(page.url())
    await cdp.send('Storage.clearDataForOrigin', { origin, storageTypes: types })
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
  confirmBar(page, ERROR_BANNER).getByRole('button', { name: START_FRESH, exact: true })

const eraseButton = (page: Page) =>
  confirmBar(page, ERROR_BANNER).getByRole('button', { name: ERASE })

async function pressIfShown(page: Page) {
  const button = startFresh(page).or(eraseButton(page))
  if (await button.isVisible()) await button.click({ timeout: 5_000 }).catch(() => {})
}

/**
 * Recover a site we just cleared, including explicit erasure if Chromium left storage broken.
 * Stop once one page runs Waffle OS and every other page follows it.
 */
async function settleByButton(pages: readonly Page[]): Promise<Page> {
  const expected = [Phase.Ready as Phase].concat(pages.slice(1).map(() => Phase.Following))
  let leader: Page | undefined
  await expect(async () => {
    for (const page of pages) await pressIfShown(page)
    const states = await Promise.all(pages.map((page) => settled(page).catch(() => undefined)))
    const phases = states.map((state) => state?.phase)
    expect(phases.toSorted(), JSON.stringify(states)).toEqual(expected.toSorted())
    leader = pages[phases.indexOf(Phase.Ready)]
  }).toPass({ timeout: SETTLE_TIMEOUT_MS, intervals: [1_000] })
  if (!leader) throw new Error('No tab is ready after clearing site data')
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

/** Counts the requests to clear the site from now on. */
function countClears(context: BrowserContext): () => number {
  let requests = 0
  context.on('request', (request) => {
    if (request.url().endsWith(CLEAR_SITE_DATA_PATH)) requests++
  })
  return () => requests
}

/** The workspace is new, takes a file, and still has it after a reload. */
async function expectUsable(page: Page, others: readonly Page[] = []) {
  const session = await current(page)
  // readText also returns undefined for a directory. No entry should survive at this path.
  const entry = await session.evaluate(
    (s, file) => s.runtime.filesystem.stat(file, { follow: false }),
    OLD_FILE,
  )
  expect(entry).toBeUndefined()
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
  await navigate(settings, QUIET_PAGE)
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
  await navigate(settings, QUIET_PAGE)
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
  await navigate(settings, QUIET_PAGE)
  // Leaves no page of the site at work, so that nothing can meet the clear.
  await navigate(page, 'about:blank')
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
  await navigate(later, shellUrl('/', ShellMode.Console))
  await expectUsable(await settleByButton([later]))
})

test('of two open tabs one starts fresh and the other follows it', async ({ context, page }) => {
  await open(page)
  await save(page, OLD_FILE, 'old')
  const previous = await volumePath(page)
  const other = await follower(page)
  await clearSite(context, page, [page])
  await focus(page)
  // Ready and Following also describe the tabs before the leader notices the clear.
  await expectCleared(page)
  // The follower has nothing to lose, so it loads again by itself and may start first.
  const leader = await settleByButton([page, other])
  expect(await volumePath(leader)).not.toEqual(previous)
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
  await navigate(settings, QUIET_PAGE)
  // Firefox holds the clear up until the leader is gone; the others are done well before that.
  const clearing = clearSite(context, settings)
  await Promise.race([clearing, new Promise((resolve) => setTimeout(resolve, UNNOTICED_MS))])
  await page.close()
  await clearing
  expect((await runAgain(other)).length).toBeLessThanOrEqual(1)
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
  // Nobody told this page of the clear. Its own start cannot work in Chromium, so it must reload.
  expect(await runAgain(page)).toEqual(['Boot'])
  await expectUsable(page)
})

/** Clear `types`, then create a file through a directory handle from before. */
async function clearUnderHandle(context: BrowserContext, page: Page, types: string) {
  const helper = await context.newPage()
  await navigate(helper, QUIET_PAGE)
  const stale = await helper.evaluateHandle(
    async (path) => {
      let directory = await navigator.storage.getDirectory()
      for (const name of path) directory = await directory.getDirectoryHandle(name)
      return directory
    },
    await volumePath(helper),
  )
  await navigate(page, 'about:blank')
  await clearOnce(context, helper, types)
  const created = await stale.evaluate((directory) =>
    directory.getFileHandle('probe', { create: true }).then(
      () => 'created',
      (error: unknown) => (error as DOMException).name,
    ),
  )
  return { helper, created }
}

/**
 * Chromium's recipe for broken storage: one create through a directory handle from before a
 * clear of every storage type. A busy page makes such a call only now and then.
 */
async function breakStorage(context: BrowserContext, page: Page) {
  const { helper, created } = await clearUnderHandle(context, page, EVERY_TYPE)
  expect(created).toBe('NotFoundError')
  await helper.close()
}

async function expectUnavailable(page: Page) {
  const banner = confirmBar(page, ERROR_BANNER)
  await expect(banner).toContainText(CANNOT_OPEN, { timeout: SETTLE_TIMEOUT_MS })
  await expect(startFresh(page)).toBeVisible({ timeout: SETTLE_TIMEOUT_MS })
  await expect(banner).not.toContainText(CLEARED)
  expect((await settled(page)).code).toBe(VfsErrorCode.StorageRestartRequired)
}

async function expectBroken(page: Page) {
  await navigate(page, shellUrl('/', ShellMode.Console))
  await expectUnavailable(page)
}

async function expectEraseOffered(page: Page) {
  await startFresh(page).click()
  await expect(confirmBar(page, ERROR_BANNER)).toContainText(FILES_REMAIN, {
    timeout: SETTLE_TIMEOUT_MS,
  })
  await expect(eraseButton(page)).toBeVisible()
  await expect(startFresh(page)).toHaveCount(0)
  expect((await settled(page)).remedy).toBe(Remedy.EraseStorage)
}

/** Hold the next root `page` asks for, so that its check goes on with one from before a clear. */
function holdRoot(page: Page) {
  return page.evaluateHandle(() => {
    const { prototype } = StorageManager
    const { getDirectory } = prototype
    const held = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    prototype.getDirectory = async function () {
      prototype.getDirectory = getDirectory
      const root = await getDirectory.call(this)
      held.resolve()
      await gate.promise
      return root
    }
    return { held: held.promise, release: gate.resolve }
  })
}

async function verifyLateErase(context: BrowserContext, page: Page, during: boolean) {
  await open(page)
  await breakStorage(context, page)
  await expectBroken(page)
  await expectEraseOffered(page)
  const clears = countClears(context)
  const ticket = await page.evaluate((key) => localStorage.getItem(key), ERASE_TICKET)
  expect(ticket).toBeTruthy()
  const root = during ? await holdRoot(page) : undefined
  if (root) {
    await eraseButton(page).click()
    await root.evaluate(({ held }) => held)
  }

  const newer = await context.newPage()
  await navigate(newer, QUIET_PAGE)
  await clearOnce(context, newer)
  await open(newer)
  await save(newer, NEW_FILE, 'kept')
  // Force the same ticket across buckets so only the root identity protects the file.
  await newer.evaluate(({ key, value }) => localStorage.setItem(key, value), {
    key: ERASE_TICKET,
    value: ticket!,
  })

  if (root) await root.evaluate(({ release }) => release())
  else await eraseButton(page).click()
  await expect.poll(() => phaseOf(page), { timeout: SETTLE_TIMEOUT_MS }).toBe(Phase.Following)
  expect(clears()).toBe(0)
  await page.close()
  await newer.reload()
  await ready(newer)
  expect(await readFile(newer, NEW_FILE)).toBe('kept')
}

test.describe('storage that the clear left broken', () => {
  test.skip(({ browserName }) => browserName !== CHROMIUM, 'Only Chromium breaks this way')

  test('Enter cannot erase it, even after two failed starts', async ({ context, page }) => {
    await open(page)
    await save(page, OLD_FILE, 'old')
    await breakStorage(context, page)
    await expectBroken(page)
    expect(await page.evaluate((key) => localStorage.getItem(key), ERASE_TICKET)).toBeNull()
    const clears = countClears(context)
    await page.keyboard.press('Enter')
    await expect(eraseButton(page)).toBeVisible({ timeout: SETTLE_TIMEOUT_MS })
    expect(clears()).toBe(0)
    await eraseButton(page).click()
    await ready(page)
    expect(clears()).toBe(1)
    await expectUsable(page)
  })

  test('does not come from clearing only the files, and a page boots by itself', async ({
    context,
    page,
  }) => {
    await open(page)
    await save(page, OLD_FILE, 'old')
    await page.evaluate((key) => localStorage.setItem(key, 'earlier prompt'), ERASE_TICKET)
    const { helper, created } = await clearUnderHandle(context, page, ONLY_FILES)
    expect(created).toBe('NotFoundError')
    // A files-only clear leaves the old ticket behind. The next boot revokes it.
    expect(await helper.evaluate((key) => localStorage.getItem(key), ERASE_TICKET)).not.toBeNull()
    await open(page)
    expect(await page.evaluate((key) => localStorage.getItem(key), ERASE_TICKET)).toBeNull()
    await expectUsable(page)
  })

  test('that may have files is erased only by a button that says so', async ({ context, page }) => {
    await open(page)
    await save(page, OLD_FILE, 'old')
    await breakStorage(context, page)
    await expectBroken(page)
    const clears = countClears(context)
    await expectEraseOffered(page)
    // Enter only tries again, which finds the same.
    await page.keyboard.press('Enter')
    await expectUnavailable(page)
    await expectEraseOffered(page)
    expect(clears()).toBe(0)

    const route = `**${CLEAR_SITE_DATA_PATH}`
    await page.route(route, (request) => request.fulfill({ status: 404 }))
    await eraseButton(page).click()
    const banner = confirmBar(page, ERROR_BANNER)
    await expect(banner).toContainText(BY_HAND, { timeout: SETTLE_TIMEOUT_MS })
    await expect(banner).toContainText(FILES_REMAIN)
    await page.unroute(route)

    await eraseButton(page).click()
    await ready(page)
    expect(clears()).toBe(2)
    await expectUsable(page)
  })

  for (const { when, during } of [
    { when: 'before the user presses erase', during: false },
    { when: 'while the erase checks the storage', during: true },
  ]) {
    test(`that was cleared and used again ${when} keeps the new files`, async ({
      context,
      page,
    }) => {
      await verifyLateErase(context, page, during)
    })
  }

  test('is cleared once when two tabs press, and never under the workspace that followed', async ({
    context,
    page,
  }) => {
    await open(page)
    await save(page, OLD_FILE, 'old')
    await breakStorage(context, page)
    const [second, late] = [await context.newPage(), await context.newPage()]
    const clears = countClears(context)
    for (const tab of [page, second, late]) await expectBroken(tab)

    for (const tab of [page, second, late]) await expectEraseOffered(tab)
    expect(clears()).toBe(0)
    await Promise.all([eraseButton(page).click(), eraseButton(second).click()])
    const leader = await settleByButton([page, second])
    expect(clears()).toBe(1)
    await save(leader, NEW_FILE, 'kept')

    // This tab still shows the failure from before the repair.
    await eraseButton(late).click()
    await expect.poll(() => phaseOf(late), { timeout: SETTLE_TIMEOUT_MS }).toBe(Phase.Following)
    expect(clears()).toBe(1)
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
  const clears = countClears(context)
  // What "Start fresh" does in a tab whose starts wrongly reported broken storage.
  const repair = async () =>
    (await current(other)).evaluate((session) =>
      session.platform.site.repairStorage(new AbortController().signal),
    )
  expect(await repair()).toBe(StorageRepair.Running)
  await page.close()
  await ready(other)
  await closeSession(other)
  expect(await repair()).toBe(StorageRepair.Working)

  // A transient failure offers erase. By the time the user answers, the site works again.
  const session = await current(other)
  const question = await session.evaluate(async ({ platform }) => {
    const { prototype } = FileSystemDirectoryHandle
    const { getDirectoryHandle } = prototype
    prototype.getDirectoryHandle = () =>
      Promise.reject(new DOMException('broken', 'InvalidStateError'))
    try {
      return await platform.site.repairStorage(new AbortController().signal)
    } finally {
      prototype.getDirectoryHandle = getDirectoryHandle
    }
  })
  expect(question).toBe(StorageRepair.HoldsFiles)
  const result = await session.evaluate(({ platform }) =>
    platform.site.eraseStorage(new AbortController().signal),
  )
  expect(result).toBe(StorageRepair.Working)
  expect(clears()).toBe(0)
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
  await navigate(attacker, elsewhere + QUIET_PAGE)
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
  expect((await navigate(link, target))?.status()).toBe(405)

  await focus(page)
  await page.reload()
  await ready(page)
  expect(await readFile(page, NEW_FILE)).toBe('kept')
})
