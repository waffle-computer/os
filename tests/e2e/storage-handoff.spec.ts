import { expect, type BrowserContext, type Page } from '@playwright/test'
import { VfsErrorCode } from '@waffle-os/runtime'
import { navigate } from './navigation'
import { Phase, Remedy, Wait } from '../../src/session/state'
import { NOTICE } from '../../src/ui/recovery'
import { confirmBar, current, expectNoHostPrompt, open, ready, test, volumePath } from './workspace'

const CONTENTION = 'NoModificationAllowedError'
const OTHER_TAB = 'another tab'
const MISSING = '/storage-handoff-helper'
const STATUS_LOG = '__statusLog'
const STALE_WORKER = '__staleHandleWorker'
const HelperReply = { Held: 'held', Released: 'released' } as const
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
async function holdHandle(helper: Page, missing?: string) {
  await navigate(helper, MISSING)
  const file = missing ?? (await volumePath(helper))
  const result = await helper.evaluate(
    ({ file, reply, command, key, contention }) => {
      const source = `
        async function hold(file) {
          const directory = await navigator.storage.getDirectory()
          const handle = await directory.getFileHandle(file)
          for (;;) {
            try {
              self.handle = await handle.createSyncAccessHandle()
              return
            } catch (error) {
              if (error.name !== '${contention}') throw error
              await new Promise((resolve) => setTimeout(resolve, 100))
            }
          }
        }
        onmessage = ({ data }) => {
          if (data === '${command.Release}') {
            self.handle.close()
            postMessage('${reply.Released}')
            return
          }
          hold(data).then(
            () => postMessage('${reply.Held}'),
            (error) => postMessage(String(error)),
          )
        }
      `
      const worker = new Worker(URL.createObjectURL(new Blob([source])))
      Reflect.set(window, key, worker)
      return new Promise<string>((resolve, reject) => {
        worker.onmessage = ({ data }) => resolve(data)
        worker.onerror = (event) => reject(new Error(event.message))
        worker.postMessage(file)
      })
    },
    {
      file,
      contention: CONTENTION,
      reply: HelperReply,
      command: HelperCommand,
      key: STALE_WORKER,
    },
  )
  if (result !== HelperReply.Held) throw new Error(`${file}: ${result}`)
  return file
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

const RootState = { Torn: 'torn', Foreign: 'foreign' } as const
type RootState = (typeof RootState)[keyof typeof RootState]

/**
 * Spoils both root records of this test's closed volume. Torn ones keep their format marker, foreign
 * ones lose it.
 */
async function spoilRoots(page: Page, state: RootState) {
  const file = await volumePath(page)
  const session = await current(page)
  await session.evaluate((s) => s.close())
  await navigate(page, MISSING)
  await page.evaluate(
    async ({ name, isForeign }) => {
      const blockBytes = 4096
      const markerBytes = 8
      const directory = await navigator.storage.getDirectory()
      const handle = await directory.getFileHandle(name)
      const before = await handle.getFile()
      const roots = new Uint8Array(await before.slice(0, 2 * blockBytes).arrayBuffer())
      const writer = await handle.createWritable({ keepExistingData: true })
      try {
        for (const offset of [0, blockBytes]) {
          const at = isForeign ? offset : offset + markerBytes
          await writer.seek(at)
          await writer.write(isForeign ? 'foreign!' : Uint8Array.of(roots[at]! + 1))
        }
        await writer.close()
      } catch (error) {
        await writer.abort().catch(() => {})
        throw error
      }
    },
    { name: file, isForeign: state === RootState.Foreign },
  )
  return file
}

function untilHandoffWait(page: Page) {
  return expect
    .poll(async () => (await settled(page).catch(() => undefined))?.wait, {
      timeout: SETTLE_TIMEOUT_MS,
    })
    .toBe(Wait.StorageHandoff)
}

async function expectHandoffTimeout(app: Page, path: string) {
  await phase(app).toBe(Phase.Failed)
  const state = await settled(app)
  expect(state.code).toBe(VfsErrorCode.StorageHandoffTimeout)
  expect(state.remedy).toBe(Remedy.Retry)
  expect(state.detail).toContain(`${CONTENTION}: `)
  expect(state.message).toContain(state.detail)
  expect(state.message).toContain(path)
  expect(state.message).toContain('restart the browser')
  await expect(app.getByRole('status')).toContainText(CONTENTION)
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
async function bootPastStaleHandle(context: BrowserContext, page: Page) {
  await open(page)
  const path = await holdHandle(page)
  await recordStatus(context)
  const app = await context.newPage()
  await navigate(app, '/')
  await untilHandoffWait(app)
  expect((await settled(app)).message).toContain(path)
  // The wait is shown in the bar, never written into a terminal.
  await expect(confirmBar(app, 'waiting')).toContainText(path)
  await expectNoHostPrompt(app)
  return { app, path }
}

test('the stale handle worker reports a missing file', async ({ page }) => {
  await open(page)
  await expect(holdHandle(page, 'missing')).rejects.toThrow('missing: NotFoundError')
})

test('a stale volume handle held forever waits, then fails with the browser’s text', async ({
  context,
  page,
}) => {
  const { app, path } = await bootPastStaleHandle(context, page)
  await expectHandoffTimeout(app, path)
})

test('a stale volume handle released during the wait boots to Ready', async ({ context, page }) => {
  const { app } = await bootPastStaleHandle(context, page)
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
  // The helper gets the file only once the app's runtime has let go of it, so after the clear
  // nothing but the held handle is left in the old bucket.
  await holdHandle(page)
  await clearSiteData(context, page, 'all')
  await navigate(page, '/', { waitUntil: 'commit' })
  await ready(page)
  await expectNoOtherTabBlamed(page)
})

// Chromium keeps the lock of a sync access handle that was open while only `file_systems` was cleared,
// until the browser restarts. New storage has other paths, so the lock holds nobody up.
test('clearing site data the way DevTools does and reloading reaches Ready', async ({
  context,
  page,
}) => {
  await clearSiteDataAndReload(context, page, DEVTOOLS_STORAGE_TYPES)
  await ready(page)
  await expectNoOtherTabBlamed(page)
})

test('a workspace with two damaged root records offers erase, which boots a fresh workspace', async ({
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
  await spoilRoots(page, RootState.Torn)

  const app = await context.newPage()
  await navigate(app, '/')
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

test('a workspace in a format that the runtime does not know stays as it is, and only Retry is offered', async ({
  context,
  page,
}) => {
  await open(page)
  const file = await spoilRoots(page, RootState.Foreign)
  const content = () =>
    page.evaluate(async (name) => {
      const root = await navigator.storage.getDirectory()
      const bytes = await (await (await root.getFileHandle(name)).getFile()).arrayBuffer()
      return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)))
    }, file)
  const before = await content()

  const app = await context.newPage()
  await navigate(app, '/')
  await phase(app).toBe(Phase.Failed)
  const failed = await settled(app)
  expect(failed.code).toBe(VfsErrorCode.UnsupportedFormat)
  expect(failed.remedy).toBeUndefined()
  expect(failed.message).toMatch(
    /^This version of Waffle OS cannot open the workspace\. .*this file is not a volume\.$/,
  )
  await expect(confirmBar(app, 'error').getByRole('button')).toHaveText(['Retry'])
  await expectNoHostPrompt(app)
  await app.close()
  expect(await content()).toEqual(before)
})
