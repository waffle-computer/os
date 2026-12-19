import type { SiteDataHost } from '../../src/session/site-data'
import { CLEAR_SITE_DATA_HEADER, CLEAR_STORAGE } from '../../src/session/site-data-contract'

const BROKEN = new DOMException(
  'the state had changed since it was read from disk',
  'InvalidStateError',
)

/** A site whose storage a clear may have broken: nothing can be created until it is cleared. */
export class Site {
  failure: Error | undefined = BROKEN
  estimate: StorageEstimate & { usageDetails?: object } = { usage: 0, usageDetails: {} }
  local: Map<string, string> | undefined = new Map()
  clears = 0
  reloads = 0
  answer = () => new Response(null, { headers: { [CLEAR_SITE_DATA_HEADER]: CLEAR_STORAGE } })
  readonly directories = new Set<string>()
  readonly requests: { readonly path: string; readonly method: string | undefined }[] = []
  private held: Promise<unknown> = Promise.resolve()

  /** One tab's browser; every tab of the site shares the storage and the locks. */
  readonly host = {
    storage: {
      getDirectory: async () => ({
        getDirectoryHandle: async (name: string) => {
          if (this.failure) throw this.failure
          this.directories.add(name)
        },
        removeEntry: async (name: string) => void this.directories.delete(name),
      }),
      estimate: async () => this.estimate,
    },
    localStorage: () => {
      const { local } = this
      if (!local) throw new DOMException('refused', 'SecurityError')
      return {
        getItem: (key: string) => local.get(key) ?? null,
        setItem: (key: string, value: string) => void local.set(key, value),
      }
    },
    locks: {
      request: (_name: string, _options: LockOptions, work: () => Promise<unknown>) => {
        const result = this.held.then(work)
        this.held = result.catch(() => {})
        return result
      },
    },
    fetch: async (path: string, { method }: RequestInit) => {
      this.requests.push({ path, method })
      const { headers, status } = this.answer()
      if (headers.has(CLEAR_SITE_DATA_HEADER)) this.clear()
      // As in Chromium, the page cannot see that header.
      return new Response(null, { status })
    },
    reload: () => {
      this.reloads++
    },
  } as unknown as SiteDataHost

  private clear(): void {
    this.clears++
    this.failure = undefined
    this.directories.clear()
    this.local?.clear()
  }
}
