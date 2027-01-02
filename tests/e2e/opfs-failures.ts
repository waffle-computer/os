import type { BrowserContext } from '@playwright/test'

export const INVALID_STATE = { name: 'InvalidStateError', message: 'temporary' } as const
export const DENIED = { name: 'NotAllowedError', message: 'OPFS blocked' } as const

/** Fail only the first disk Workers. The browser keeps the actual workspace throughout. */
export async function failOpens(
  context: BrowserContext,
  failures: number,
  error: typeof INVALID_STATE | typeof DENIED = INVALID_STATE,
) {
  let opens = 0
  await context.route('**/disk-worker-*.js', async (route) => {
    if (++opens > failures) return route.continue()
    const response = await route.fetch()
    const raise = `throw new DOMException("${error.message}", "${error.name}")`
    // WebKit can collect the navigator.storage wrapper before the first Worker message.
    // Patch the Worker's prototypes so the fault survives a new wrapper. A listing failure
    // keeps the real root and its native isSameEntry check.
    const fail =
      error.name === DENIED.name
        ? `StorageManager.prototype.getDirectory = async () => { ${raise} }`
        : `FileSystemDirectoryHandle.prototype.keys = async function* () { ${raise} }`
    await route.fulfill({
      response,
      headers: { ...response.headers(), 'cache-control': 'no-store' },
      body: fail + ';\n' + (await response.text()),
    })
  })
  return () => opens
}
