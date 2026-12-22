import { expect, type BrowserContext, type Page } from '@playwright/test'
import { VfsErrorCode } from '@waffle-os/runtime'
import { Phase, Remedy, type State } from '../../src/session/state'
import { externalClear } from './external-clear'
import { navigate } from './navigation'
import { park, parkWhenHidden, setVisibility, Visibility } from './visibility'
import {
  closeSession,
  confirmBar,
  current,
  follower,
  mirrorReady,
  open,
  ready,
  shellUrl,
  test,
  volumePath,
} from './workspace'
import { ShellMode } from '../../src/wm'

const CLEARED = "The browser's data for this site was cleared."
const CANNOT_OPEN =
  "The browser can't open its storage for this site. Files may still be there. " +
  'Close all Waffle OS tabs and restart the browser, then try again.'
const START_FRESH = 'Start fresh'
const RETRY = 'Retry'
const FORMER_ROUTE = '/clear-site-data'
const INVALID_STATE = { name: 'InvalidStateError', message: 'temporary' } as const
const DENIED = { name: 'NotAllowedError', message: 'OPFS blocked' } as const
const ENABLE_STORAGE = 'Open Waffle OS in its own HTTPS tab with OPFS storage enabled and retry.'
const MARKER = 'test:before-failed-open'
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
const SETTLE_POLL_INTERVALS = [200, 300, 500]
const FOCUS_INTERVAL_MS = 250
/** How long a clear goes on under a leader that nobody gives the focus. */
const UNNOTICED_MS = 2_000

test.describe.configure({ timeout: 300_000 })

// A removed endpoint would return 404. Fail even on an unsuccessful request to it.
const requests = new WeakMap<BrowserContext, string[]>()
test.beforeEach(({ context }) => {
  const attempts: string[] = []
  requests.set(context, attempts)
  context.on('request', (request) => {
    if (new URL(request.url()).pathname === FORMER_ROUTE) attempts.push(request.url())
  })
})

test.afterEach(({ context }) => {
  expect(requests.get(context)).toEqual([])
})

async function settled(
  page: Page,
): Promise<Pick<State, 'phase' | 'code' | 'remedy' | 'message' | 'detail'>> {
  const session = await current(page)
  return session.evaluate(({ state: { phase, code, remedy, message, detail } }) => ({
    phase,
    code,
    remedy,
    message,
    detail,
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
  if (test.info().project.use.browserName === CHROMIUM) {
    const cdp = await context.newCDPSession(page)
    const { origin } = new URL(page.url())
    try {
      await cdp.send('Storage.clearDataForOrigin', { origin, storageTypes: types })
    } finally {
      await cdp.detach()
    }
    return
  }
  const status = await page.evaluate(
    async ({ path, method }) => (await fetch(path, { method })).status,
    externalClear,
  )
  expect(status).toBe(200)
}

const startFresh = (page: Page) =>
  confirmBar(page, ERROR_BANNER).getByRole('button', { name: START_FRESH, exact: true })

async function pressIfShown(page: Page) {
  const button = startFresh(page)
  if (await button.isVisible()) await button.click({ timeout: 5_000 }).catch(() => {})
}

/** Stop once one page runs Waffle OS and every other page follows it. */
async function settleByButton(pages: readonly Page[]): Promise<Page> {
  const expected = [Phase.Ready as Phase].concat(pages.slice(1).map(() => Phase.Following))
  let leader: Page | undefined
  await expect(async () => {
    for (const page of pages) await pressIfShown(page)
    const states = await Promise.all(pages.map((page) => settled(page).catch(() => undefined)))
    const phases = states.map((state) => state?.phase)
    expect(phases.toSorted(), JSON.stringify(states)).toEqual(expected.toSorted())
    leader = pages[phases.indexOf(Phase.Ready)]
  }).toPass({ timeout: SETTLE_TIMEOUT_MS, intervals: SETTLE_POLL_INTERVALS })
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
  }).toPass({ timeout: SETTLE_TIMEOUT_MS, intervals: SETTLE_POLL_INTERVALS })
  await ready(page)
  return pressed
}

async function expectOldFileGone(page: Page) {
  const session = await current(page)
  // readText also returns undefined for a directory. No entry should survive at this path.
  const entry = await session.evaluate(
    (s, file) => s.runtime.filesystem.stat(file, { follow: false }),
    OLD_FILE,
  )
  expect(entry).toBeUndefined()
}

/** The workspace is new, takes a file, and still has it after a reload. */
async function expectUsable(page: Page, others: readonly Page[] = []) {
  await expectOldFileGone(page)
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
  await expect(banner.getByRole('button')).toHaveCount(1)
  expect(await settled(page)).toMatchObject({
    phase: Phase.Failed,
    code: VfsErrorCode.OwnerLost,
    remedy: Remedy.StartFresh,
  })
  const lost = await current(page)
  expect(await lost.evaluate((s) => s.attached)).toBe(false)
  expect(await lost.evaluate((s) => s.checkpoint())).toMatchObject({ ok: false })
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
  await Promise.all([page.waitForEvent('domcontentloaded'), startFresh(page).click()])
  await ready(page)
  await expectUsable(page)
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
  await mirrorReady(other)
  await clearSite(context, page, [page])
  await focus(page)
  // Ready and Following also describe the tabs before the leader notices the clear.
  await expectCleared(page)
  // The follower has nothing to lose, so it loads again by itself and may start first.
  const leader = await settleByButton([page, other])
  expect(await volumePath(leader)).not.toEqual(previous)
  const copy = leader === page ? other : page
  await mirrorReady(copy)
  await expectUsable(leader, [copy])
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

async function expectUnavailable(page: Page) {
  const banner = confirmBar(page, ERROR_BANNER)
  await expect(banner).toContainText(CANNOT_OPEN, { timeout: SETTLE_TIMEOUT_MS })
  const detail = `${INVALID_STATE.name}: ${INVALID_STATE.message}`
  expect(await settled(page)).toMatchObject({
    phase: Phase.Failed,
    code: VfsErrorCode.StorageRestartRequired,
    remedy: Remedy.Retry,
    message: CANNOT_OPEN,
    detail,
  })
  await expect(banner).toContainText(detail)
  await expect(banner).not.toContainText(CLEARED)
  await expect(banner.getByRole('button')).toHaveText([RETRY])
}

test.describe('Chromium DevTools storage selection', () => {
  test.skip(({ browserName }) => browserName !== CHROMIUM, 'Requires Chromium DevTools')

  test('a single external clear after a failed start opens a new volume', async ({
    context,
    page,
  }) => {
    const { saved } = await failedStart(page, 2)

    // The test driver clears its own preview origin. The failed page has no erase action.
    expect(new URL(page.url()).origin).toBe(`http://127.0.0.1:${process.env.PREVIEW_PORT}`)
    await clearOnce(context, page)
    await navigate(page, 'about:blank')
    await open(page)
    expect(await volumePath(page)).not.toEqual(saved.volume)
    await expectUsable(page)
    expect(await page.evaluate((key) => localStorage.getItem(key), MARKER)).toBeNull()
  })

  test('does not come from clearing only the files, and a page boots by itself', async ({
    context,
    page,
  }) => {
    await open(page)
    await save(page, OLD_FILE, 'old')
    const marker = 'test:before-files-only-clear'
    await page.evaluate((key) => localStorage.setItem(key, 'kept'), marker)
    const { helper, created } = await clearUnderHandle(context, page, ONLY_FILES)
    expect(created).toBe('NotFoundError')
    expect(await helper.evaluate((key) => localStorage.getItem(key), marker)).toBe('kept')
    await open(page)
    await expectUsable(page)
    expect(await page.evaluate((key) => localStorage.getItem(key), marker)).toBe('kept')
  })
})

/** Leave the first tab's banner unanswered while another tab saves new files. */
async function expectLateActionSafe(page: Page, action: typeof START_FRESH | typeof RETRY) {
  const newer = await page.context().newPage()
  await open(newer)
  const writer = await current(newer)
  const volume = await volumePath(newer)
  await save(newer, NEW_FILE, 'kept')
  await confirmBar(page, ERROR_BANNER).getByRole('button', { name: action, exact: true }).click()
  await expect.poll(() => phaseOf(page), { timeout: SETTLE_TIMEOUT_MS }).toBe(Phase.Following)
  expect(await writer.evaluate((s) => s.state.phase)).toBe(Phase.Ready)
  expect(await readFile(newer, NEW_FILE)).toBe('kept')
  await page.close()
  await newer.reload()
  await ready(newer)
  expect(await volumePath(newer)).toEqual(volume)
  expect(await readFile(newer, NEW_FILE)).toBe('kept')
  return newer
}

test('a late Start fresh follows the new writer without replaying the old workspace', async ({
  context,
  page,
}) => {
  await open(page)
  await save(page, OLD_FILE, 'old')
  const previous = await volumePath(page)
  await clearSite(context, page, [page])
  await focus(page)
  await expectCleared(page)
  const newer = await expectLateActionSafe(page, START_FRESH)
  expect(await volumePath(newer)).not.toEqual(previous)
  await expectOldFileGone(newer)
})

// Fail the OPFS worker's first opens without changing the browser's storage.
async function failOpens(
  context: BrowserContext,
  failures: number,
  error: typeof INVALID_STATE | typeof DENIED = INVALID_STATE,
) {
  let opens = 0
  await context.route('**/opfs-io-worker-*.js', async (route) => {
    if (++opens > failures) return route.continue()
    const response = await route.fetch()
    const raise = `throw new DOMException("${error.message}", "${error.name}")`
    // Permission denial fails acquisition. Restart advice requires a failed listing of a
    // current root, so fail the listing of every root this Worker gets and leave getDirectory
    // and the native isSameEntry check intact. The runtime also asks for a root it never lists
    // when the Worker starts, so a fault in the first root alone would go unnoticed.
    const fail =
      error === DENIED
        ? `navigator.storage.getDirectory = async () => { ${raise} }`
        : `{
            const open = navigator.storage.getDirectory.bind(navigator.storage)
            navigator.storage.getDirectory = async () => {
              const root = await open()
              root.values = async function* () { ${raise} }
              return root
            }
          }`
    await route.fulfill({
      response,
      headers: { ...response.headers(), 'cache-control': 'no-store' },
      body: fail + ';\n' + (await response.text()),
    })
  })
  return () => opens
}

async function openWithoutClearing(page: Page) {
  const context = page.context()
  await context.route(
    (url) => url.pathname === FORMER_ROUTE || url.pathname === externalClear.path,
    (route) => {
      requests.get(context)!.push(route.request().url())
      return route.abort()
    },
  )
  await open(page)
}

async function haltSavedWorkspace(page: Page) {
  await openWithoutClearing(page)
  const navigations: string[] = []
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) navigations.push(frame.url())
  })
  await save(page, OLD_FILE, 'old')
  await page.evaluate((key) => localStorage.setItem(key, 'kept'), MARKER)
  const volume = await volumePath(page)
  await closeSession(page)
  return { volume, navigations }
}

async function failedStart(page: Page, failures: number) {
  const saved = await haltSavedWorkspace(page)
  const opens = await failOpens(page.context(), failures)
  await page.keyboard.press('Enter')
  await expectUnavailable(page)
  expect(opens()).toBe(2)
  expect(saved.navigations).toEqual([])
  return { saved, opens }
}

async function expectIntact(page: Page, volume: readonly string[]) {
  expect(await volumePath(page)).toEqual(volume)
  expect(await readFile(page, OLD_FILE)).toBe('old')
  expect(await page.evaluate((key) => localStorage.getItem(key), MARKER)).toBe('kept')
}

async function retryAndSave(
  page: Page,
  saved: Awaited<ReturnType<typeof haltSavedWorkspace>>,
  opens: () => number,
) {
  const before = opens()
  await confirmBar(page, ERROR_BANNER).getByRole('button', { name: RETRY, exact: true }).click()
  await ready(page)
  expect(opens()).toBe(before + 1)
  await expectIntact(page, saved.volume)
  await save(page, NEW_FILE, 'kept')
  expect(saved.navigations).toEqual([])
  await page.reload()
  await ready(page)
  await expectIntact(page, saved.volume)
  expect(await readFile(page, NEW_FILE)).toBe('kept')
  expect(saved.navigations).toEqual([page.url()])
}

test('persistent OPFS failure retries once per start and Retry preserves the workspace', async ({
  page,
}) => {
  const { saved, opens } = await failedStart(page, 4)

  const failed = await current(page)
  const before = await failed.evaluateHandle((s) => s.state)
  await page.keyboard.press('Enter')
  await expect.poll(() => failed.evaluate((s, old) => s.state !== old, before)).toBe(true)
  await expectUnavailable(page)
  expect(opens()).toBe(4)

  await retryAndSave(page, saved, opens)
})

test('denied OPFS waits for Retry and preserves the workspace when access returns', async ({
  context,
  page,
}) => {
  const saved = await haltSavedWorkspace(page)
  const opens = await failOpens(context, 1, DENIED)
  await page.keyboard.press('Enter')
  const banner = confirmBar(page, ERROR_BANNER)
  await expect(banner).toContainText(ENABLE_STORAGE, { timeout: SETTLE_TIMEOUT_MS })
  const state = await settled(page)
  expect(state.phase).toBe(Phase.Failed)
  expect(state.code).toBe(VfsErrorCode.StorageUnavailable)
  expect(state.remedy).toBeUndefined()
  expect(state.message).toContain(DENIED.message)
  expect(state.message).toContain(ENABLE_STORAGE)
  await expect(banner).toContainText(DENIED.message)
  await expect(banner).not.toContainText(CANNOT_OPEN)
  await expect(banner).not.toContainText(CLEARED)
  await expect(banner.getByRole('button')).toHaveText([RETRY])
  expect(opens()).toBe(1)

  await retryAndSave(page, saved, opens)
})

test('one transient storage failure retries automatically on the saved workspace', async ({
  context,
  page,
}) => {
  const saved = await haltSavedWorkspace(page)
  const opens = await failOpens(context, 1)
  await page.keyboard.press('Enter')
  await ready(page)
  expect(opens()).toBe(2)
  await expectIntact(page, saved.volume)
  expect(saved.navigations).toEqual([])
})

test('a late Retry follows the writer that opened the intact workspace', async ({ page }) => {
  const { saved } = await failedStart(page, 2)
  const newer = await expectLateActionSafe(page, RETRY)
  await expectIntact(newer, saved.volume)
  expect(saved.navigations).toEqual([])
})
