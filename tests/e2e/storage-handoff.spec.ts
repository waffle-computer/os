import { expect, type BrowserContext, type Page } from '@playwright/test'
import { VfsErrorCode } from '@waffle-os/runtime'
import { Phase, Remedy, Wait } from '../../src/session/state'
import { NOTICE } from '../../src/ui/recovery'
import { confirmBar, current, expectNoHostPrompt, open, ready, screen, test } from './workspace'

const OTHER_TAB = 'another tab'
const MISSING = '/storage-handoff-helper'
const STATUS_LOG = '__statusLog'
const STALE_WORKER = '__staleHandleWorker'
const WORKSPACE_DIR = ['waffle-disks', 'waffle-os'] as const
const HelperReply = { Held: 'held', Released: 'released', Removed: 'removed' } as const
const HelperCommand = { Release: 'release' } as const
// Two 20 s handoff budgets (the first attempt and its one automatic retry) plus boot.
const SETTLE_TIMEOUT_MS = 75_000
const DEVTOOLS_STORAGE_TYPES = [
  'cookies',
  'file_systems',
  'indexeddb',
  'local_storage',
  'shader_cache',
  'websql',
  'service_workers',
  'cache_storage',
  'interest_groups',
  'shared_storage',
  'storage_buckets',
].join(',')

test.skip(({ browserName }) => browserName !== 'chromium', 'Chromium contention text and CDP')
test.describe.configure({ timeout: 150_000 })

async function recordStatus(context: BrowserContext) {
  await context.addInitScript((key) => {
    const seen: string[] = []
    Reflect.set(window, key, seen)
    new MutationObserver(() => {
      for (const element of document.querySelectorAll('[role="status"]')) {
        const text = element.textContent ?? ''
        if (seen.at(-1) !== text) seen.push(text)
      }
    }).observe(document, { subtree: true, childList: true, characterData: true })
  }, STATUS_LOG)
}

function statusLog(page: Page) {
  return page.evaluate((key) => (Reflect.get(window, key) as string[]).join('\n'), STATUS_LOG)
}

async function settled(page: Page) {
  const session = await current(page)
  return session.evaluate(({ state }) => ({
    phase: state.phase,
    wait: state.wait,
    code: state.code,
    detail: state.detail,
    remedy: state.remedy,
    message: state.message,
  }))
}

function phase(page: Page) {
  return expect.poll(async () => (await settled(page).catch(() => undefined))?.phase, {
    timeout: SETTLE_TIMEOUT_MS,
  })
}

async function expectNoOtherTabBlamed(page: Page) {
  expect(await statusLog(page)).not.toContain(OTHER_TAB)
}

// A same-origin dedicated worker holds a sync access handle without any Web Lock, as a closing
// page's storage worker can after its lock is gone.
async function holdHandle(helper: Page, file: string) {
  await helper.goto(MISSING)
  return helper.evaluate(
    async ({ file, dir, reply, command, key }) => {
      const source = `
        onmessage = async ({ data }) => {
          if (data === '${command.Release}') {
            self.handle.close()
            postMessage('${reply.Released}')
            return
          }
          let directory = await navigator.storage.getDirectory()
          for (const name of ${JSON.stringify(dir)}) directory = await directory.getDirectoryHandle(name)
          const handle = await directory.getFileHandle(data)
          for (;;) {
            try {
              self.handle = await handle.createSyncAccessHandle()
              postMessage('${reply.Held}')
              return
            } catch {
              await new Promise((resolve) => setTimeout(resolve, 100))
            }
          }
        }
      `
      const worker = new Worker(URL.createObjectURL(new Blob([source])))
      Reflect.set(window, key, worker)
      return new Promise((resolve, reject) => {
        worker.onmessage = ({ data }) => resolve(data)
        worker.onerror = (event) => reject(new Error(event.message))
        worker.postMessage(file)
      })
    },
    { file, dir: WORKSPACE_DIR, reply: HelperReply, command: HelperCommand, key: STALE_WORKER },
  )
}

function releaseHandle(helper: Page) {
  return helper.evaluate(
    ({ key, command }) => {
      const worker = Reflect.get(window, key) as Worker
      return new Promise((resolve, reject) => {
        worker.onmessage = ({ data }) => resolve(data)
        worker.onerror = (event) => reject(new Error(event.message))
        worker.postMessage(command.Release)
      })
    },
    { key: STALE_WORKER, command: HelperCommand },
  )
}

// Delete the volume's `meta` and keep its extents, as a partial site clear can. The closed page's
// storage worker may still hold `meta` for a moment, so retry until it lets go.
async function removeMeta(helper: Page) {
  await helper.goto(MISSING)
  return helper.evaluate(
    async ({ dir, removed }) => {
      let directory = await navigator.storage.getDirectory()
      for (const name of dir) directory = await directory.getDirectoryHandle(name)
      for (;;) {
        try {
          await directory.removeEntry('meta')
          const names: string[] = []
          for await (const name of directory.keys()) names.push(name)
          return { reply: removed, names }
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
      }
    },
    { dir: WORKSPACE_DIR, removed: HelperReply.Removed },
  )
}

function untilHandoffWait(page: Page) {
  return expect
    .poll(async () => (await settled(page).catch(() => undefined))?.wait, {
      timeout: SETTLE_TIMEOUT_MS,
    })
    .toBe(Wait.StorageHandoff)
}

async function expectHandoffTimeout(app: Page, file: string) {
  await phase(app).toBe(Phase.Failed)
  const state = await settled(app)
  expect(state.code).toBe(VfsErrorCode.StorageHandoffTimeout)
  expect(state.remedy).toBe(Remedy.Retry)
  expect(state.detail).toContain('NoModificationAllowedError: ')
  expect(state.message).toContain(state.detail)
  expect(state.message).toContain(`waffle-disks/waffle-os/${file}`)
  expect(state.message).toContain('restart the browser')
  await expect(app.getByRole('status')).toContainText('NoModificationAllowedError')
  // The failure is one error banner that retries; nothing is offered for erasing.
  const banner = confirmBar(app, 'error')
  await expect(banner).toContainText('restart the browser')
  await expect(banner.getByRole('button', { name: 'Retry' })).toBeVisible()
  await expect(banner.getByRole('button', { name: 'Erase workspace' })).toHaveCount(0)
  await expect(confirmBar(app, 'waiting')).toHaveCount(0)
  await expectNoHostPrompt(app)
  await expectNoOtherTabBlamed(app)
}

// Hold `file` from a stale worker, open the app in a new page and wait until it reports the wait.
async function bootPastStaleHandle(context: BrowserContext, page: Page, file: string) {
  await open(page)
  expect(await holdHandle(page, file)).toBe(HelperReply.Held)
  await recordStatus(context)
  const app = await context.newPage()
  await app.goto('/')
  await untilHandoffWait(app)
  expect((await settled(app)).message).toContain(`waffle-disks/waffle-os/${file}`)
  // The wait is shown in the bar, never written into a terminal.
  await expect(confirmBar(app, 'waiting')).toContainText(`waffle-disks/waffle-os/${file}`)
  await expectNoHostPrompt(app)
  return app
}

for (const file of ['meta', 'e0']) {
  test(`a stale ${file} handle held forever waits, then fails with the browser's text`, async ({
    context,
    page,
  }) => {
    const app = await bootPastStaleHandle(context, page, file)
    await expectHandoffTimeout(app, file)
  })
}

test('a stale meta handle released during the wait boots to Ready', async ({ context, page }) => {
  const app = await bootPastStaleHandle(context, page, 'meta')
  expect(await releaseHandle(page)).toBe(HelperReply.Released)
  await ready(app)
  const state = await settled(app)
  expect(state.wait).toBeUndefined()
  expect(state.code).toBeUndefined()
  await expect(confirmBar(app, 'waiting')).toHaveCount(0)
  await expectNoOtherTabBlamed(app)
})

async function clearSiteData(context: BrowserContext, page: Page, storageTypes: string) {
  const cdp = await context.newCDPSession(page)
  const { origin } = new URL(page.url())
  await cdp.send('Storage.clearDataForOrigin', { origin, storageTypes })
  await cdp.detach()
}

async function clearSiteDataAndReload(context: BrowserContext, page: Page, storageTypes: string) {
  await recordStatus(context)
  await open(page)
  await clearSiteData(context, page, storageTypes)
  await page.reload({ waitUntil: 'commit' })
}

// Clearing everything deletes the origin's storage bucket and gives it a new one, so a sync
// handle that a closing page still holds in the old bucket does not block the reload.
test('clearing all site data under a stale handle and reloading at once reaches Ready', async ({
  context,
  page,
}) => {
  await recordStatus(context)
  await open(page)
  // The helper gets `meta` only once the app's runtime has let go of it, so after the clear
  // nothing but the held handle is left in the old bucket.
  expect(await holdHandle(page, 'meta')).toBe(HelperReply.Held)
  await clearSiteData(context, page, 'all')
  await page.goto('/', { waitUntil: 'commit' })
  await ready(page)
  await expectNoOtherTabBlamed(page)
})

test('a page whose site data was cleared says so, and its button gets a working shell', async ({
  context,
  page,
}) => {
  await open(page)
  await clearSiteData(context, page, 'all')
  await page.evaluate(() => void window.dispatchEvent(new Event('focus')))
  const banner = confirmBar(page, 'error')
  await expect(banner).toContainText("the site's data was cleared", { timeout: SETTLE_TIMEOUT_MS })
  await expect(banner).toContainText('Retry to load the page again.')
  await banner.getByRole('button', { name: 'Retry' }).click()
  await ready(page)
  await page.keyboard.type('echo "works $((6 * 7))"')
  await page.keyboard.press('Enter')
  await expect.poll(() => screen(page)).toContain('works 42')
})

const PROBE_FILE = 'probe'
const CHROMIUM_STALE_STATE = 'the state had changed since it was read from disk'
const RESTART_BROWSER = 'Close every tab of this site and restart the browser.'

// A running workspace opens extent files as it writes, through directory handles from before any
// clear. Chromium 159 breaks the origin's OPFS when such a handle creates a file after all site
// data is cleared: every later directory create fails with `InvalidStateError` until the browser
// restarts, and retrying does not help. The runtime reports that as `STORAGE_RESTART_REQUIRED`, so
// the reload tells the user to restart the browser, offers no remedy, shows the browser's text and
// never claims another tab holds the workspace. This is a Chromium bug: if Chromium fixes it, the
// create no longer breaks OPFS and this test should expect Ready instead.
test('an OPFS create through a handle from before clearing all site data asks for a browser restart', async ({
  context,
  page,
}) => {
  await recordStatus(context)
  await open(page)
  const staleDirectory = await page.evaluateHandle(async (dir) => {
    let directory = await navigator.storage.getDirectory()
    for (const name of dir) directory = await directory.getDirectoryHandle(name)
    return directory
  }, WORKSPACE_DIR)
  await clearSiteData(context, page, 'all')
  const created = await staleDirectory.evaluate(
    (directory, file) =>
      directory.getFileHandle(file, { create: true }).then(
        () => 'created',
        (error: unknown) => (error as DOMException).name,
      ),
    PROBE_FILE,
  )
  await staleDirectory.dispose()
  expect(created).toBe('NotFoundError')

  await page.reload({ waitUntil: 'commit' })
  await phase(page).toBe(Phase.Failed)
  const state = await settled(page)
  expect(state.code).toBe(VfsErrorCode.StorageRestartRequired)
  expect(state.remedy).toBeUndefined()
  expect(state.detail).toContain('InvalidStateError: ')
  expect(state.detail).toContain(CHROMIUM_STALE_STATE)
  expect(state.message).toContain(state.detail)
  expect(state.message).toContain(RESTART_BROWSER)
  const banner = confirmBar(page, 'error')
  await expect(banner).toContainText(CHROMIUM_STALE_STATE)
  await expect(banner).toContainText(RESTART_BROWSER)
  await expect(banner.getByRole('button', { name: 'Erase workspace' })).toHaveCount(0)
  await expectNoHostPrompt(page)
  await expectNoOtherTabBlamed(page)
})

// Chromium keeps the lock of a sync access handle open while `file_systems` is cleared without
// the rest of the storage key, until the browser restarts, so no wait can reach Ready here.
test('clearing site data the way DevTools does and reloading reports the held file', async ({
  context,
  page,
}) => {
  await clearSiteDataAndReload(context, page, DEVTOOLS_STORAGE_TYPES)
  await untilHandoffWait(page)
  await expectHandoffTimeout(page, 'meta')
})

test('a workspace with extents but no meta offers erase, which boots an empty workspace', async ({
  context,
  page,
}) => {
  await open(page)
  const session = await current(page)
  await session.evaluate((s) => s.runtime.filesystem.writeFile('/home/user/before-erase', 'x'))
  await session.evaluate((s) => s.checkpoint())
  expect(
    await session.evaluate((s) => s.runtime.filesystem.stat('/home/user/before-erase')),
  ).toBeDefined()
  const removed = await removeMeta(page)
  expect(removed.reply).toBe(HelperReply.Removed)
  expect(removed.names).not.toContain('meta')
  expect(removed.names.length).toBeGreaterThan(0)

  const app = await context.newPage()
  await app.goto('/')
  await phase(app).toBe(Phase.Failed)
  const failed = await settled(app)
  expect(failed.code).toBe(VfsErrorCode.CorruptDisk)
  expect(failed.remedy).toBe(Remedy.EraseWorkspace)
  await expect(app.getByRole('status')).toContainText('damaged')
  const banner = confirmBar(app, 'error')
  await expect(banner).toContainText('damaged')
  await expectNoHostPrompt(app)

  await banner.getByRole('button', { name: 'Erase workspace' }).click()
  await ready(app)
  await expect(banner).toBeHidden()
  await expect(confirmBar(app, NOTICE)).toContainText('Erased the damaged workspace.')
  const fresh = await current(app)
  const survivor = await fresh.evaluate((s) => s.runtime.filesystem.stat('/home/user/before-erase'))
  expect(survivor).toBeUndefined()
})
