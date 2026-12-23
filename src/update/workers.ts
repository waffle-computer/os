import { BOOT_WORKERS } from '../../scripts/update-contract'
import { changed, CHECK_LIMIT_MS, documentId, requiredFiles } from './verify'

/**
 * A browser does not say which file a Worker missed, and the runtime only reports that the Worker
 * did not start. So this checks the files of all Workers of a boot. One missing file proves the
 * update, and ends the other requests.
 */
export async function checkWorkers(signal: AbortSignal): Promise<boolean> {
  const id = documentId()
  if (!id) return false
  const proven = new AbortController()
  const stop = AbortSignal.any([signal, proven.signal, AbortSignal.timeout(CHECK_LIMIT_MS)])
  const checks = requiredFiles(BOOT_WORKERS).map(async (path) => {
    if (await changed(location.origin + path, id, stop)) return
    throw new Error(`No update removed ${path}`)
  })
  return Promise.any(checks)
    .then(
      () => true,
      () => false,
    )
    .finally(() => proven.abort())
}
