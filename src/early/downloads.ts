import { INSTALLED_KEY, type WorkerGroup } from './contract'

/** How long a Worker waits for its file. After that it asks for the file itself. */
const WORKER_WAIT_MS = 10_000

/**
 * `fetch` for a file that the page may have asked for already. The caller then owns that download:
 * its signal ends it, and asking again downloads the file again.
 */
export function earlyFetch(
  file: string | URL,
  { signal }: { readonly signal?: AbortSignal } = {},
): Promise<Response> {
  const url = new URL(file, location.href).href
  const early = globalThis.waffleEarly?.downloads.get(url)
  if (!early) return fetch(url, { signal })
  globalThis.waffleEarly?.downloads.delete(url)
  const stop = () => early.stop.abort(signal?.reason)
  if (signal?.aborted) stop()
  signal?.addEventListener('abort', stop, { once: true })
  return early.response
}

/** Ends the downloads that nobody has taken. Whatever needs such a file later asks for it again. */
export function cancelEarlyDownloads(): void {
  const early = globalThis.waffleEarly
  if (!early) return
  early.stopWorkers.abort()
  for (const { stop } of early.downloads.values()) stop.abort()
  early.downloads.clear()
}

/**
 * Until a group of Workers finds its files in the browser's cache. WebKit downloads a file again for
 * a Worker that starts while the page is still downloading it.
 */
export async function workerFiles(group: WorkerGroup): Promise<void> {
  const files = globalThis.waffleEarly?.workers[group]
  if (!files) return
  const limit = Promise.withResolvers<void>()
  const timer = setTimeout(limit.resolve, WORKER_WAIT_MS)
  await Promise.race([files, limit.promise])
  clearTimeout(timer)
}

/** The system is up, so its programs are on the disk. The next start leaves them out. */
export function rememberPrograms(): void {
  const programs = globalThis.waffleEarly?.programs
  if (!programs) return
  try {
    localStorage.setItem(INSTALLED_KEY, programs)
  } catch {
    // The next start then downloads programs that it has.
  }
}

/** Paths of the scripts that the page asked for early and that did not arrive. */
export function failedScripts(): Iterable<string> {
  return globalThis.waffleEarly?.failed ?? []
}
