import { FailedLoad } from '../session/load'
import { META_PREFIX, type Owner } from '../../scripts/update-contract'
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
 * LINK, or a rejection that carries its URL, identifies a file. A link may fail before or after
 * the rejection, including while Session is disposing.
 */
export class LoadEvidence {
  readonly #payloads = new Set<unknown>()
  readonly #failed = new Set<string>()
  readonly #loaded = new Set<string>()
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
      this.#loaded.add(path)
      return
    }
    if (this.#failed.has(path) || this.#loaded.has(path)) return
    this.#failed.add(path)
    if (this.#checking) this.#check(path)
  }

  #check(path: string): void {
    if (this.#loaded.has(path)) return
    void this.probe(path, this.signal).then((verified) => {
      if (verified && !this.#loaded.has(path)) this.#result.resolve(true)
    })
  }

  close(): void {
    this.#end.abort()
  }

  /** `file` is the path that `error` itself names. The answer about it is final. */
  verify(error: unknown, file?: string): Promise<boolean> | undefined {
    const named = file !== undefined && this.required.has(file)
    if (this.signal.aborted || (!named && !this.#payloads.has(error))) {
      this.close()
      return
    }
    if (named) void this.probe(file, this.signal).then(this.#result.resolve)
    else this.#checkLinks()
    return within(this.#result.promise, CHECK_LIMIT_MS).finally(() => this.close())
  }

  #checkLinks(): void {
    this.#checking = true
    this.#payloads.clear()
    for (const path of this.#failed) this.#check(path)
  }
}

function observe(owner: Owner, signal?: AbortSignal) {
  const id = documentId()
  if (!id || signal?.aborted) return
  const meta = document.querySelector<HTMLMetaElement>(`meta[name="${META_PREFIX}${owner}"]`)
  if (!meta?.content) return
  const { origin } = location
  const evidence = new LoadEvidence(
    new Set(meta.content.split(' ')),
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
  window.addEventListener('error', link, options)
  window.addEventListener('load', link, options)
  window.addEventListener('vite:preloadError', (event) => evidence.preload(event.payload), options)
  return evidence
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
    const file = error instanceof AssetLoadError ? assetPath(error.url, location.origin) : undefined
    const checked = evidence?.verify(error, file)
    if (checked) throw new FailedLoad(error, within(checked, DEADLINE_MS), checked)
    throw error
  }
}
