import { expect, type BrowserContext, type Page } from '@playwright/test'
import { current, open, screen, test } from './workspace'

const BUSY = 'held by another tab'
const TAKEOVER_PROMPT = 'Take over or retry'
const MISSING = '/storage-handoff-helper'
const STATUS_LOG = '__statusLog'
const HELD = 'held'
const SETTLE_TIMEOUT_MS = 60_000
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
test.describe.configure({ timeout: 120_000 })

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
    code: state.code,
    detail: state.detail,
    remedy: state.remedy,
    message: state.message,
  }))
}

async function expectNeverBusy(page: Page) {
  expect(await statusLog(page)).not.toContain(BUSY)
  expect(await screen(page)).not.toContain(TAKEOVER_PROMPT)
  await expect(page.locator('[data-confirm-id="busy"]')).toHaveCount(0)
}

// A same-origin dedicated worker holds a sync access handle without any Web Lock, as a closing
// page's storage worker can after its lock is gone.
async function holdHandle(helper: Page, file: string) {
  await helper.goto(MISSING)
  return helper.evaluate(
    async ({ file, held }) => {
      const source = `
        onmessage = async ({ data }) => {
          const root = await navigator.storage.getDirectory()
          const disks = await root.getDirectoryHandle('waffle-disks')
          const workspace = await disks.getDirectoryHandle('waffle-os')
          const handle = await workspace.getFileHandle(data)
          for (;;) {
            try {
              self.handle = await handle.createSyncAccessHandle()
              postMessage('${held}')
              return
            } catch (error) {
              await new Promise((resolve) => setTimeout(resolve, 100))
            }
          }
        }
      `
      const worker = new Worker(URL.createObjectURL(new Blob([source])))
      const reply = await new Promise((resolve) => {
        worker.onmessage = ({ data }) => resolve(data)
        worker.postMessage(file)
      })
      Reflect.set(window, 'staleHandleWorker', worker)
      return reply
    },
    { file, held: HELD },
  )
}

const HANDOFF_TIMEOUT = 'STORAGE_HANDOFF_TIMEOUT'
const IO_ERROR = 'IO_ERROR'
// The runtime's extent window starts when `meta` opens, so whether boot first opens `e0` inside
// it (handoff timeout) or after it (EIO) depends on boot timing. Both are honest verdicts.
const VERDICTS = { meta: [HANDOFF_TIMEOUT], e0: [HANDOFF_TIMEOUT, IO_ERROR] } as const

for (const [file, codes] of Object.entries(VERDICTS)) {
  test(`a stale ${file} handle fails with the browser's text and never offers takeover`, async ({
    context,
    page,
  }) => {
    await open(page)
    expect(await holdHandle(page, file)).toBe(HELD)

    await recordStatus(context)
    const app = await context.newPage()
    await app.goto('/')
    await expect
      .poll(async () => (await settled(app).catch(() => undefined))?.phase, {
        timeout: SETTLE_TIMEOUT_MS,
      })
      .toBe('failed')
    const state = await settled(app)
    expect(codes).toContain(state.code)
    expect(state.remedy).toBe('retry')
    expect(state.detail).toContain('NoModificationAllowedError: ')
    expect(state.message).toContain(state.detail)
    expect(state.message).toContain(`waffle-disks/waffle-os/${file}`)
    await expect(app.getByRole('status')).toContainText('NoModificationAllowedError')
    await expectNeverBusy(app)
  })
}

for (const [label, storageTypes] of [
  ['all', 'all'],
  ['the DevTools list', DEVTOOLS_STORAGE_TYPES],
] as const) {
  test(`clearing site data (${label}) and reloading never reports another tab`, async ({
    context,
    page,
    baseURL,
  }) => {
    await recordStatus(context)
    await open(page)
    const cdp = await context.newCDPSession(page)
    await cdp.send('Storage.clearDataForOrigin', {
      origin: new URL(baseURL!).origin,
      storageTypes,
    })
    await page.reload({ waitUntil: 'commit' })
    await expect
      .poll(async () => (await settled(page).catch(() => undefined))?.phase, {
        timeout: SETTLE_TIMEOUT_MS,
      })
      .toMatch(/^(ready|failed)$/)
    await expectNeverBusy(page)
  })
}
