import { test, type Page } from '@playwright/test'
import { RELEASE_BASE } from '../../scripts/release-pin'
import { RecoveryBanner } from '../../src/ui/recovery'
import { capped, pageLocks } from './settle'
import { BOOT_TIMEOUT_MS, confirmBar, isWarmContext, sessionState } from './workspace'

/** The site's own files, unlike packages, load in every boot. */
const PACKAGE_ASSET_GLOB = /(?:\.tgz|(?<!ghostty-vt-\*)\.wasm)$/

const READ_TIMEOUT_MS = 2_000
interface PackageRequest {
  ms: number
  file: string
}

const packages = new WeakMap<Page, PackageRequest[]>()
function watchBoot(page: Page) {
  if (packages.has(page)) return
  const requests: PackageRequest[] = []
  packages.set(page, requests)
  const start = Date.now()
  page.on('request', (request) => {
    const url = request.url()
    if (url.startsWith(RELEASE_BASE))
      requests.push({ ms: Date.now() - start, file: url.slice(RELEASE_BASE.length) })
  })
}

async function attachBoot(page: Page, glob: string) {
  const read = (work: Promise<unknown>) => capped(work, READ_TIMEOUT_MS, 'No answer').catch(String)
  const [session, locks] = await Promise.all([read(sessionState(page)), read(pageLocks(page))])
  const body = JSON.stringify({ glob, session, locks, packages: packages.get(page) })
  await test.info().attach('boot.json', { contentType: 'application/json', body })
  return body
}

/**
 * Delay the imported module while letting its request finish. WebKit can wait for
 * outstanding script downloads before settling fonts or taking a screenshot.
 */
export async function holdModule(page: Page, glob: string) {
  const started = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const name = 'holdBootModule'
  await page.exposeFunction(name, () => {
    started.resolve()
    return gate.promise
  })
  await page.route(glob, async (route) => {
    const response = await route.fetch()
    const body = `await globalThis.${name}();\n${await response.text()}`
    await route.fulfill({ response, body })
  })
  return { started: started.promise, release: gate.resolve }
}

/** Signal the first request before holding it and all later matches until release. */
export async function holdAsset(page: Page, glob: string) {
  if (isWarmContext(page.context()) && PACKAGE_ASSET_GLOB.test(glob)) {
    throw new Error(
      `holdAsset(${JSON.stringify(glob)}) requires test.use({ workspaceProfile: WorkspaceProfile.Cold }) so the package is not already installed in OPFS.`,
    )
  }
  watchBoot(page)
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
