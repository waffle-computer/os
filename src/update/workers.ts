import { BOOT_WORKERS } from '../../scripts/update-contract'
import { FailedLoad } from '../session/load'
import { changed, CHECK_LIMIT_MS, DEADLINE_MS, documentId, requiredFiles, within } from './verify'

/**
 * A browser does not say which file a Worker missed, and the runtime only reports that the Worker
 * did not start. So this checks the files of all Workers of a boot. One missing file proves the
 * update. While every file is still there, `error` keeps its own message.
 */
export function checkWorkers(error: unknown, signal?: AbortSignal): FailedLoad | undefined {
  const id = documentId()
  const files = requiredFiles(BOOT_WORKERS)
  if (!id || !files.length) return
  const end = new AbortController()
  const stop = signal ? AbortSignal.any([signal, end.signal]) : end.signal
  const { promise, resolve } = Promise.withResolvers<boolean>()
  stop.addEventListener('abort', () => resolve(false), { once: true })
  const checks = files.map(async (path) => {
    if (await changed(location.origin + path, id, stop)) resolve(true)
  })
  void Promise.all(checks).then(() => resolve(false))
  const late = within(promise, CHECK_LIMIT_MS).finally(() => end.abort())
  return new FailedLoad(error, within(late, DEADLINE_MS), late, () => end.abort())
}
