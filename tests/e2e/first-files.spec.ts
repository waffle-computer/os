import { expect, type Page } from '@playwright/test'
import { RELEASE_BASE } from '../../scripts/release-pin'
import { BootKey } from '../../src/bootloader/contract'
import { RecoveryBanner } from '../../src/ui/recovery'
import { RELOAD } from '../../src/update/panic'
import { ShellMode, type ShellModeValue } from '../../src/wm'
import { BOOT_PACKAGE } from './early'
import { ENTRY, gone, refuse, silence, startFirstFilesSite } from './first-files-site'
import { holdAsset } from './held-asset'
import { navigate } from './navigation'
import { Scenario, startServers, switchSite } from './update-proxy'
import { closeSession, confirmBar, ready, shellUrl, test, WorkspaceProfile } from './workspace'

test.use({ workspaceProfile: WorkspaceProfile.Cold })
test.describe.configure({ timeout: 120_000 })

/** Files that no list names: a stylesheet, what libraries fetch by themselves, and Workers. */
const UNNAMED =
  /^\/assets\/(?:mode|wafflify|canvas-compose|opfs-io-worker|fs-worker|process-owner-worker|notification-worker|preview1-worker)-/
const SUPPORT_WORKER = /^\/assets\/support-/
/** Nothing else runs until the desktop is there, so whatever loads before it is the page's own doing. */
const DESKTOP = /^\/assets\/desktop-/
const EMULATOR = /^\/assets\/ghostty-vt-/
const NETWORK = /^\/assets\/runtime-/
const UNAVAILABLE = 503
/** The desktop, the terminal, the session and the runtime. */
const FIRST_FILE = /^\/assets\/(?:desktop|renderer|ghostty-vt|browser|runtime|support|fs-worker)-/
const RENDERER = /^\/assets\/renderer-/
const BOOT_PROGRAMS = ['init', 'hostctl', 'dash', 'bash'].map(
  (name) => new URL(`${name}.wasm`, RELEASE_BASE).href,
)

/** The boot programs that the page asks for from now on. */
function watchPrograms(page: Page) {
  const urls: string[] = []
  page.on('request', (request) => {
    if (BOOT_PROGRAMS.includes(request.url())) urls.push(request.url())
  })
  return urls
}

/** The page has made its last request ahead of the code. The programs come right after the system. */
const allNamed = (page: Page) =>
  page.waitForFunction(() => document.querySelector('link[href^="/assets/runtime-"]'))

/** The files that a start asks for one by one when the page names none. */
async function neededFiles(page: Page, baseURL: string, mode: ShellModeValue) {
  await using site = await startFirstFilesSite(baseURL, { names: false })
  await navigate(page, shellUrl(`${site.origin}/`, mode))
  await ready(page)
  return Array.from(site.downloads.keys())
}

for (const mode of [ShellMode.Desktop, ShellMode.Console]) {
  test(`${mode}: the page names each file that its first prompt needs, and no other`, async ({
    page,
    baseURL,
  }) => {
    const needed = await neededFiles(page, baseURL!, mode)
    await using site = await startFirstFilesSite(baseURL!)
    const programs = watchPrograms(page)
    const release = site.hold(DESKTOP)
    await navigate(page, shellUrl(`${site.origin}/`, mode), { waitUntil: 'commit' })
    // A browser that cannot use its first renderer goes on to the next one.
    const later = (path: string) => UNNAMED.test(path) || RENDERER.test(path)
    const compared = () => ({
      missing: needed.filter((path) => !site.downloads.has(path) && !later(path)),
      unused: Array.from(site.downloads.keys()).filter((path) => !needed.includes(path)),
      programs: programs.toSorted(),
    })
    await expect
      .poll(compared)
      .toEqual({ missing: [], unused: [], programs: BOOT_PROGRAMS.toSorted() })

    release()
    await ready(page)
    const repeated = Array.from(site.downloads).filter(([, count]) => count > 1)
    expect(repeated).toEqual([])
    expect(programs.toSorted()).toEqual(BOOT_PROGRAMS.toSorted())
  })
}

test('a start with the programs on the disk asks for none of them', async ({ page, baseURL }) => {
  await using site = await startFirstFilesSite(baseURL!)
  await navigate(page, shellUrl(`${site.origin}/`, ShellMode.Console))
  await ready(page)
  const programs = watchPrograms(page)
  const release = site.hold(DESKTOP)
  await page.reload({ waitUntil: 'commit' })
  await allNamed(page)
  release()
  await ready(page)
  expect(programs).toEqual([])
})

test('the boot menu asks for none of the files', async ({ page, baseURL }) => {
  await using site = await startFirstFilesSite(baseURL!)
  const programs = watchPrograms(page)
  await navigate(page, `${site.origin}/?boot=menu`)
  await expect(page.getByText('Loading firmware menu...')).toHaveCount(0)
  expect(programs).toEqual([])
  // The menu has a chunk and a stylesheet of its own.
  const downloads = Array.from(site.downloads.keys())
  expect(downloads.filter((path) => FIRST_FILE.test(path))).toEqual([])
})

/** Settles once the browser has given up its download of bash. */
const cancelled = (page: Page) =>
  page.waitForEvent('requestfailed', (request) => request.url().endsWith('/bash.wasm'))

test('opening the boot menu ends the downloads that nobody has taken', async ({ page }) => {
  const program = await holdAsset(page, BOOT_PACKAGE)
  const desktop = await holdAsset(page, '**/assets/desktop-*.js')
  await navigate(page, '/', { waitUntil: 'commit' })
  await Promise.all([program.requested, desktop.requested])
  const ended = cancelled(page)
  await page.keyboard.press(BootKey.Interrupt)
  await ended
  await expect(page.locator('#bootloader')).toBeVisible()
  program.release()
})

test('a system that fails to start ends the downloads that nobody has taken', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'locks', { value: undefined }))
  const program = await holdAsset(page, BOOT_PACKAGE)
  const desktop = await holdAsset(page, '**/assets/desktop-*.js')
  await navigate(page, '/', { waitUntil: 'commit' })
  await program.requested
  const ended = cancelled(page)
  desktop.release()
  await ended
  await expect(confirmBar(page, RecoveryBanner.Error)).toBeVisible()
  program.release()
})

test('the page draws while its scripts are still on their way', async ({ page, baseURL }) => {
  await using site = await startFirstFilesSite(baseURL!)
  site.override(DESKTOP, silence)
  await navigate(page, `${site.origin}/`, { waitUntil: 'commit' })
  const paints = () =>
    page.evaluate(() => performance.getEntriesByName('first-contentful-paint').length)
  await expect.poll(paints).toBe(1)
  await expect(page.getByText('Booting default target...')).toBeVisible()
})

test('the support check does not wait for a download of the page', async ({ page, baseURL }) => {
  await using site = await startFirstFilesSite(baseURL!)
  // The browser says for whom it asks: this is a `fetch` of the page, and the Worker gets its file.
  site.override(SUPPORT_WORKER, silence, 'empty')
  await navigate(page, shellUrl(`${site.origin}/`, ShellMode.Console))
  await ready(page)
})

test('an early download that failed is asked for again', async ({ page, baseURL }) => {
  await using site = await startFirstFilesSite(baseURL!)
  const recover = site.override(EMULATOR, refuse(UNAVAILABLE))
  const release = site.hold(DESKTOP)
  await navigate(page, shellUrl(`${site.origin}/`, ShellMode.Console), { waitUntil: 'commit' })
  await site.requested(EMULATOR)
  // The page has the answer once a later request of its own is through.
  await page.evaluate(() => fetch('/').then((response) => response.text()))
  recover()
  release()
  await ready(page)
})

test('a script that failed early and then loaded says nothing about a later boot', async ({
  page,
  baseURL,
}) => {
  await using site = await startFirstFilesSite(baseURL!)
  const recover = site.override(NETWORK, refuse(UNAVAILABLE))
  const release = site.hold(DESKTOP)
  await navigate(page, shellUrl(`${site.origin}/`, ShellMode.Console), { waitUntil: 'commit' })
  await site.requested(NETWORK)
  await page.evaluate(() => fetch('/').then((response) => response.text()))
  recover()
  release()
  await ready(page)
  await closeSession(page)
  site.override(NETWORK, gone)
  await page.keyboard.press('Enter')
  await ready(page)
})

for (const [what, reply] of [
  ['an update removed', gone],
  ['the server cannot give out', refuse(UNAVAILABLE)],
] as const) {
  test(`a page whose code ${what} asks for no other file`, async ({ page, baseURL }) => {
    await using site = await startFirstFilesSite(baseURL!)
    site.override(ENTRY, reply)
    await navigate(page, `${site.origin}/`, { waitUntil: 'load' })
    expect(Array.from(site.downloads.keys())).toEqual([])
  })
}

test.describe('after an update', () => {
  let stages: Awaited<ReturnType<typeof startServers>>
  test.beforeAll(async () => {
    stages = await startServers()
  })
  test.afterAll(async () => {
    await stages?.stop()
  })

  test('a named script that is gone before any code needs it offers Reload', async ({ page }) => {
    await using site = await switchSite(stages, 'runtime', Scenario.Isolated)
    const code = Promise.withResolvers<void>()
    // The server has sent the desktop before the update, and the page gets it after.
    await page.route(`${site.origin}/assets/desktop-*.js`, async (route) => {
      const response = await route.fetch()
      await code.promise
      await route.fulfill({ response })
    })
    await Promise.all([
      navigate(page, `${site.origin}/?shell=console`, { waitUntil: 'commit' }),
      site.switch(),
    ])
    await expect
      .poll(() => site.requests)
      .toContainEqual({ method: 'GET', path: site.target, status: 404 })
    code.resolve()
    await expect(page.getByRole('button', { name: RELOAD, exact: true })).toBeVisible()
    expect(site.requests).toContainEqual({ method: 'HEAD', path: site.target, status: 404 })
  })
})
