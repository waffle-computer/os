import { FailedLoad } from '../session/load'
import { META_PREFIX, type Owner } from '../../scripts/update-contract'
import { assetPath, changed, DEADLINE_MS, documentId } from './verify'

/**
 * One Vite loader. The original rejection identifies the operation. Only a failed required
 * LINK identifies a URL. Either may arrive first, including while Session is disposing.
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

  verify(error: unknown): Promise<boolean> | undefined {
    if (this.signal.aborted || !this.#payloads.has(error)) {
      this.close()
      return
    }
    this.#checking = true
    this.#payloads.clear()
    const timer = setTimeout(() => this.close(), DEADLINE_MS)
    for (const path of this.#failed) this.#check(path)
    return this.#result.promise.finally(() => {
      clearTimeout(timer)
      this.close()
    })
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
    const verified = evidence?.verify(error)
    if (verified) throw new FailedLoad(error, verified)
    throw error
  }
}
