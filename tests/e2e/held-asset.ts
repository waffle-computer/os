import { test, type Page } from '@playwright/test'
import { RELEASE_BASE } from '../../scripts/release-pin'
import { RecoveryBanner } from '../../src/ui/recovery'
import { capped, pageLocks } from './settle'
import { BOOT_TIMEOUT_MS, confirmBar, isWarmContext, sessionState } from './workspace'

/** The site's own files, unlike packages, load in every boot. */
const PACKAGE_ASSET_GLOB = /(?:\.tgz|(?<!(?:ghostty-vt|wafflify)-\*)\.wasm)$/

const READ_TIMEOUT_MS = 2_000
interface PackageRequest {
  ms: number
  file: string
}

const packages = new WeakMap<Page, PackageRequest[]>()
const FILESYSTEM_TRACE = 'bootFilesystem'

/** Keep only the stage and request header. Worker messages can carry entire files. */
function traceFilesystem(key: string) {
  const filesystem = 'waffle-fs'
  const startup = 'startup-stage'
  const trace: { stage?: string; latest?: unknown } = {}
  Reflect.set(window, key, trace)
  function observe(worker: Worker) {
    worker.addEventListener('message', ({ data }) => {
      if (data?.type === startup) trace.stage = data.stage
    })
    worker.postMessage = new Proxy(worker.postMessage, {
      apply(post, target, args) {
        const { type, method, id } = args[0]
        trace.latest = { type, method, id }
        return Reflect.apply(post, target, args)
      },
    })
  }
  window.Worker = class extends Worker {
    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options)
      if (options?.name === filesystem) observe(this)
    }
  }
}

async function watchBoot(page: Page) {
  if (packages.has(page)) return
  const requests: PackageRequest[] = []
  packages.set(page, requests)
  const start = Date.now()
  page.on('request', (request) => {
    const url = request.url()
    if (url.startsWith(RELEASE_BASE))
      requests.push({ ms: Date.now() - start, file: url.slice(RELEASE_BASE.length) })
  })
  await page.addInitScript(traceFilesystem, FILESYSTEM_TRACE)
}

async function attachBoot(page: Page, glob: string) {
  const read = (work: Promise<unknown>) => capped(work, READ_TIMEOUT_MS, 'No answer').catch(String)
  const [session, locks, filesystem] = await Promise.all([
    read(sessionState(page)),
    read(pageLocks(page)),
    read(page.evaluate((key) => Reflect.get(window, key), FILESYSTEM_TRACE)),
  ])
  const body = JSON.stringify({ glob, session, locks, filesystem, packages: packages.get(page) })
  await test.info().attach('boot.json', { contentType: 'application/json', body })
  return body
}

/** Signal the first request before holding it and all later matches until release. */
export async function holdAsset(page: Page, glob: string) {
  if (isWarmContext(page.context()) && PACKAGE_ASSET_GLOB.test(glob)) {
    throw new Error(
      `holdAsset(${JSON.stringify(glob)}) requires test.use({ workspaceProfile: WorkspaceProfile.Cold }) so the package is not already installed in OPFS.`,
    )
  }
  await watchBoot(page)
  const first = Promise.withResolvers<string>()
  const gate = Promise.withResolvers<void>()
  await page.route(glob, async (route) => {
    first.resolve(route.request().url())
    await gate.promise
    await route.continue()
  })
  return { glob, requested: first.promise, release: gate.resolve }
}

/** Whether the page's code waits for the file. The page itself asks for the first files ahead of it. */
async function wanted(page: Page, requested: Promise<string>) {
  const url = await requested
  await page.waitForFunction((file) => !globalThis.waffleEarly?.downloads.get(file), url, {
    timeout: BOOT_TIMEOUT_MS,
  })
}

/**
 * Until the page's code waits for the file, or has failed. Start the boot limit when the test is
 * ready, even if it held another asset first.
 */
export async function waitForAsset(page: Page, asset: Awaited<ReturnType<typeof holdAsset>>) {
  const stop = new AbortController()
  const failure = confirmBar(page, RecoveryBanner.Error)
    .locator('.wos-confirm-title')
    .or(page.locator('#panic:not([hidden])'))
  try {
    const failed = failure.textContent({ signal: stop.signal, timeout: BOOT_TIMEOUT_MS })
    const message = await Promise.race([wanted(page, asset.requested), failed])
    if (message !== undefined) throw new Error(message ?? 'Boot failed')
    // A failure also ends the downloads that nobody has taken.
    if (await failure.count()) throw new Error((await failed) ?? 'Boot failed')
  } catch (error) {
    const report = await attachBoot(page, asset.glob)
    throw new Error(`Waiting for ${asset.glob} failed. ${String(error)}\n${report}`, {
      cause: error,
    })
  } finally {
    stop.abort()
  }
}
