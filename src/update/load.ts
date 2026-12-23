import { FailedLoad, SystemLoad } from '../session/load'
import { META_PREFIX, type Owner } from '../../scripts/update-contract'
import { failedScripts } from '../early/downloads'
import { AssetLoadError } from '../terminal/asset'
import { assetPath, changed, CHECK_LIMIT_MS, DEADLINE_MS, documentId } from './verify'

/** `answer`, or false when it takes longer than `ms`. */
function within(answer: Promise<boolean>, ms: number): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>()
  const timer = setTimeout(() => resolve(false), ms)
  void answer.then(resolve)
  return promise.finally(() => clearTimeout(timer))
}

/**
 * One Vite loader. The original rejection identifies the operation. Only a failed required
 * LINK, or a failed download that the rejection carries, identifies a file. A link may fail before
 * or after the rejection, including while Session is disposing. The last answer for a file counts.
 */
export class LoadEvidence {
  readonly #payloads = new Set<unknown>()
  /** The current failure of each file. Another failure makes the check of this one stale. */
  readonly #failed = new Map<string, symbol>()
  readonly #end = new AbortController()
  readonly #result = Promise.withResolvers<boolean>()
  #checking = false

  constructor(
    private readonly required: ReadonlySet<string>,
    private readonly probe: (url: string, signal: AbortSignal) => Promise<boolean>,
    owner?: AbortSignal,
  ) {
    this.signal = owner ? AbortSignal.any([owner, this.#end.signal]) : this.#end.signal
    this.signal.addEventListener('abort', () => this.#result.resolve(false), { once: true })
  }

  readonly signal: AbortSignal

  preload(error: unknown): void {
    if (!this.#checking && error instanceof Error) this.#payloads.add(error)
  }

  link(path: string, loaded: boolean): void {
    if (this.signal.aborted || !this.required.has(path)) return
    if (loaded) {
      this.#failed.delete(path)
      return
    }
    if (this.#failed.has(path)) return
    const failure = Symbol(path)
    this.#failed.set(path, failure)
    if (this.#checking) this.#check(path, failure)
  }

  #check(path: string, failure: symbol): void {
    void this.probe(path, this.signal).then((verified) => {
      if (verified && this.#failed.get(path) === failure) this.#result.resolve(true)
    })
  }

  close(): void {
    this.#end.abort()
  }

  /** `downloads` settle with the paths of the files that `error` itself says did not arrive. */
  verify(
    error: unknown,
    downloads: readonly Promise<string | undefined>[] = [],
  ): Promise<boolean> | undefined {
    if (this.signal.aborted || (!downloads.length && !this.#payloads.has(error))) {
      this.close()
      return
    }
    if (downloads.length) void this.#checkDownloads(downloads)
    else this.#checkLinks()
    return within(this.#result.promise, CHECK_LIMIT_MS).finally(() => this.close())
  }

  /** One missing file proves the update. Nothing does once all of them are accounted for. */
  async #checkDownloads(downloads: readonly Promise<string | undefined>[]): Promise<void> {
    const checks = downloads.map(async (download) => {
      const path = await download
      if (this.signal.aborted || !path || !this.required.has(path)) return
      if (await this.probe(path, this.signal)) this.#result.resolve(true)
    })
    await Promise.all(checks)
    this.#result.resolve(false)
  }

  #checkLinks(): void {
    this.#checking = true
    this.#payloads.clear()
    for (const [path, failure] of this.#failed) this.#check(path, failure)
  }
}

/** The files that the build lists for `owner`. */
function requiredPaths(owner: Owner): readonly string[] {
  const meta = document.querySelector<HTMLMetaElement>(`meta[name="${META_PREFIX}${owner}"]`)
  return meta?.content ? meta.content.split(' ') : []
}

function observe(owner: Owner, signal?: AbortSignal) {
  const id = documentId()
  if (!id || signal?.aborted) return
  const required = requiredPaths(owner)
  if (!required.length) return
  const { origin } = location
  const evidence = new LoadEvidence(
    new Set(required),
    (path, stop) => changed(origin + path, id, stop),
    signal,
  )
  const options = { capture: true, signal: evidence.signal }
  const link = (event: Event) => {
    const { target } = event
    if (!event.isTrusted || !(target instanceof HTMLLinkElement)) return
    const path = assetPath(target.href, origin)
    if (!path || target.rel !== (path.endsWith('.css') ? 'stylesheet' : 'modulepreload')) return
    evidence.link(path, event.type === 'load')
  }
  // The page can have named a file before this load, and that link can have failed by now.
  for (const path of failedScripts()) evidence.link(path, false)
  // A link's `load` event stops at the document. Only `error` would reach the window.
  document.addEventListener('error', link, options)
  document.addEventListener('load', link, options)
  window.addEventListener('vite:preloadError', (event) => evidence.preload(event.payload), options)
  return evidence
}

/** The files that `error` says did not arrive, as paths of this build. */
function failedDownloads(error: unknown): readonly Promise<string | undefined>[] {
  if (!(error instanceof AssetLoadError)) return []
  const { origin } = location
  return error.failedDownloads.map((download) =>
    download.then((url) => (url === undefined ? undefined : assetPath(url, origin))),
  )
}

export async function requiredLoad<T>(
  owner: Owner,
  load: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const evidence = observe(owner, signal)
  try {
    const value = await load()
    evidence?.close()
    return value
  } catch (error) {
    const checked = evidence?.verify(error, failedDownloads(error))
    if (!evidence || !checked) throw error
    throw new FailedLoad(error, within(checked, DEADLINE_MS), checked, () => evidence.close())
  }
}

/** In the order in which a boot imports them. */
const SYSTEM_LOADS = [SystemLoad.Network, SystemLoad.Listener, SystemLoad.Boot]

/**
 * The page has named the system's scripts, so it can know of a missing one before a boot starts. If
 * an update removed it, the Workers' files are gone too, and a Worker that fails names no file.
 */
export async function checkNamedScripts(signal: AbortSignal): Promise<void> {
  const id = documentId()
  const failed = new Set(failedScripts())
  if (!id || !failed.size) return
  const lists = SYSTEM_LOADS.map((owner) => requiredPaths(owner).filter((path) => failed.has(path)))
  const missing = lists.find((paths) => paths.length)
  if (!missing) return
  const stop = AbortSignal.any([signal, AbortSignal.timeout(DEADLINE_MS)])
  const urls = missing.map((path) => location.origin + path)
  const checks = await Promise.all(urls.map((url) => changed(url, id, stop)))
  const gone = urls.find((_, index) => checks[index])
  if (gone) throw new FailedLoad(new Error(`Could not load ${gone}`), Promise.resolve(true))
}
