import { expect, type Page } from '@playwright/test'
import { RELEASE_BASE } from '../../scripts/release-pin'
import { BootKey } from '../../src/bootloader/contract'
import { RecoveryBanner } from '../../src/ui/recovery'
import { RELOAD } from '../../src/update/panic'
import { ShellMode, type ShellModeValue } from '../../src/wm'
import { BOOT_PACKAGE } from './early'
import { startFirstFilesSite } from './first-files-site'
import { holdAsset } from './held-asset'
import { navigate } from './navigation'
import { Scenario, startServers, switchSite } from './update-proxy'
import { confirmBar, ready, shellUrl, test, WorkspaceProfile } from './workspace'

test.use({ workspaceProfile: WorkspaceProfile.Cold })
test.describe.configure({ timeout: 120_000 })

/** The runtime downloads this by itself, and takes no download from the page. */
const OWN_DOWNLOAD = /^\/assets\/wafflify-[\w-]{8}\.wasm$/
/** The desktop, the terminal, the session and the runtime. */
const FIRST_FILE = /^\/assets\/(?:desktop|renderer|ghostty-vt|browser|runtime|support|fs-worker)-/
const RENDERER = /^\/assets\/renderer-/
const BOOT_PROGRAMS = ['init', 'hostctl', 'dash', 'bash'].map(
  (name) => new URL(`${name}.wasm`, RELEASE_BASE).href,
)

/** The programs that the page has asked for. The entry is held, so nothing else could ask for one. */
async function namedPrograms(page: Page) {
  await page.waitForFunction(() => globalThis.waffleEarly)
  const urls = await page.evaluate(() => Array.from(globalThis.waffleEarly!.downloads.keys()))
  return urls.filter((url) => BOOT_PROGRAMS.includes(url))
}

/** The files that a start asks for one by one when the page names none. */
async function neededFiles(page: Page, baseURL: string, mode: ShellModeValue) {
  await using site = await startFirstFilesSite(baseURL, { names: false })
  await navigate(page, shellUrl(`${site.origin}/`, mode))
  await ready(page)
  return Array.from(site.downloads.keys()).filter((path) => !OWN_DOWNLOAD.test(path))
}

for (const mode of [ShellMode.Desktop, ShellMode.Console]) {
  test(`${mode}: the page names each file that its first prompt needs, and no other`, async ({
    page,
    baseURL,
  }) => {
    const needed = await neededFiles(page, baseURL!, mode)
    await using site = await startFirstFilesSite(baseURL!)
    const programs: string[] = []
    page.on('request', (request) => {
      if (BOOT_PROGRAMS.includes(request.url())) programs.push(request.url())
    })
    site.holdEntry()
    await navigate(page, shellUrl(`${site.origin}/`, mode), { waitUntil: 'commit' })
    expect((await namedPrograms(page)).toSorted()).toEqual(BOOT_PROGRAMS.toSorted())
    // A browser that cannot use its first renderer goes on to the next one.
    const compared = () => ({
      missing: needed.filter((path) => !site.downloads.has(path) && !RENDERER.test(path)),
      unused: Array.from(site.downloads.keys()).filter((path) => !needed.includes(path)),
    })
    await expect.poll(compared).toEqual({ missing: [], unused: [] })

    site.releaseEntry()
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
  site.holdEntry()
  await page.reload({ waitUntil: 'commit' })
  expect(await namedPrograms(page)).toEqual([])
  site.releaseEntry()
  await ready(page)
})

test('the boot menu asks for none of the files', async ({ page, baseURL }) => {
  await using site = await startFirstFilesSite(baseURL!)
  await navigate(page, `${site.origin}/?boot=menu`)
  await expect(page.getByText('Loading firmware menu...')).toHaveCount(0)
  expect(await namedPrograms(page)).toEqual([])
  // The menu has a chunk and a stylesheet of its own.
  const downloads = Array.from(site.downloads.keys())
  expect(downloads.filter((path) => FIRST_FILE.test(path))).toEqual([])
})

/** Settles once the browser has given up its download of bash. */
const cancelled = (page: Page) =>
  page.waitForEvent('requestfailed', (request) => request.url().endsWith('/bash.wasm'))

test('opening the boot menu ends the downloads that nobody has taken', async ({ page }) => {
  const program = await holdAsset(page, BOOT_PACKAGE)
  const entry = await holdAsset(page, '**/assets/index-*.js')
  await navigate(page, '/', { waitUntil: 'commit' })
  await Promise.all([program.requested, entry.requested])
  // The page listens for the key from here on.
  await page.locator('#panic').waitFor({ state: 'attached' })
  const ended = cancelled(page)
  await page.keyboard.press(BootKey.Interrupt)
  entry.release()
  await ended
  await expect(page.locator('#bootloader')).toBeVisible()
  program.release()
})

test('a system that fails to start ends the downloads that nobody has taken', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'locks', { value: undefined }))
  const program = await holdAsset(page, BOOT_PACKAGE)
  const ended = cancelled(page)
  await navigate(page, '/')
  await ended
  await expect(confirmBar(page, RecoveryBanner.Error)).toBeVisible()
  program.release()
})

test.describe('after an update', () => {
  let stages: Awaited<ReturnType<typeof startServers>>
  test.beforeAll(async () => {
    stages = await startServers()
  })
  test.afterAll(async () => {
    await stages?.stop()
  })

  test('a named script that is gone before any code runs offers Reload', async ({ page }) => {
    await using site = await switchSite(stages, 'desktop', Scenario.Isolated)
    const code = Promise.withResolvers<void>()
    // The server has sent the entry before the update, and the page gets it after.
    await page.route(`${site.origin}/assets/index-*.js`, async (route) => {
      const response = await route.fetch()
      await code.promise
      await route.fulfill({ response })
    })
    await Promise.all([
      navigate(page, `${site.origin}/?shell=console`, { waitUntil: 'commit' }),
      site.switch(),
    ])
    await page.waitForFunction((path) => globalThis.waffleEarly?.failed.has(path), site.target)
    code.resolve()
    await expect(page.getByRole('button', { name: RELOAD, exact: true })).toBeVisible()
    expect(site.requests).toContainEqual({ method: 'HEAD', path: site.target, status: 404 })
  })
})
