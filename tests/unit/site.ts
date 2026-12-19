import type { SiteDataHost } from '../../src/session/site-data'
import { CLEAR_SITE_DATA_HEADER, CLEAR_STORAGE } from '../../src/session/site-data-contract'

const BROKEN = new DOMException(
  'the state had changed since it was read from disk',
  'InvalidStateError',
)

interface HeldLock {
  readonly name: string
  readonly shared: boolean
  readonly released: Promise<void>
}

/** A site whose storage a clear may have broken: nothing can be created until it is cleared. */
export class Site {
  failure: Error | undefined = BROKEN
  afterRoot?: () => void
  afterCreate?: () => void
  afterComparison?: () => void
  identityFailure?: Error
  lockFailure?: Error
  markerWriteFailure?: Error
  markerReadFailure?: Error
  readonly queued = Promise.withResolvers<void>()
  readonly probes: string[] = []
  local: Map<string, string> | undefined = new Map()
  clears = 0
  /** How often a root from before a clear was used, which can delete new files in Chromium. */
  staleUses = 0
  reloads = 0
  answer = () => new Response(null, { headers: { [CLEAR_SITE_DATA_HEADER]: CLEAR_STORAGE } })
  readonly directories = new Set<string>()
  readonly requests: { readonly path: string; readonly method: string | undefined }[] = []
  private readonly locks: HeldLock[] = []

  /** One tab's browser; every tab of the site shares the storage and the locks. */
  readonly host = {
    storage: {
      getDirectory: async () => this.root(),
    },
    localStorage: () => {
      const { local } = this
      if (!local) throw new DOMException('refused', 'SecurityError')
      return {
        getItem: (key: string) => {
          if (this.markerReadFailure) throw this.markerReadFailure
          return local.get(key) ?? null
        },
        setItem: (key: string, value: string) => {
          if (this.markerWriteFailure) throw this.markerWriteFailure
          local.set(key, value)
        },
        removeItem: (key: string) => void local.delete(key),
      }
    },
    locks: {
      request: (name: string, options: LockOptions, work: (lock: object | null) => unknown) =>
        this.withLock({ name, shared: options.mode === 'shared' }, options, work),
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

  private root() {
    const { clears } = this
    this.afterRoot?.()
    return {
      clears,
      isSameEntry: async (other: { clears: number }) => {
        if (this.identityFailure) throw this.identityFailure
        this.afterComparison?.()
        return clears === other.clears
      },
      getDirectoryHandle: async (name: string) => {
        this.probes.push(name)
        if (clears !== this.clears) {
          this.staleUses++
          throw BROKEN
        }
        if (this.failure) throw this.failure
        this.directories.add(name)
        this.afterCreate?.()
      },
      removeEntry: async (name: string) => {
        if (clears !== this.clears) this.staleUses++
        this.directories.delete(name)
      },
    }
  }

  private async waitFor(held: HeldLock, signal?: AbortSignal | null): Promise<void> {
    this.queued.resolve()
    if (!signal) return held.released
    const abort = Promise.withResolvers<never>()
    const cancel = () => abort.reject(signal.reason)
    signal.addEventListener('abort', cancel)
    try {
      await Promise.race([held.released, abort.promise])
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }

  private async withLock(
    wanted: Pick<HeldLock, 'name' | 'shared'>,
    { ifAvailable, signal }: LockOptions,
    work: (lock: object | null) => unknown,
  ): Promise<unknown> {
    signal?.throwIfAborted()
    if (this.lockFailure) throw this.lockFailure
    const { name, shared } = wanted
    const blocker = () => this.locks.find((held) => held.name === name && !(shared && held.shared))
    if (ifAvailable && blocker()) return work(null)
    for (let held = blocker(); held; held = blocker()) await this.waitFor(held, signal)
    const { promise: released, resolve: release } = Promise.withResolvers<void>()
    const lock = { ...wanted, released }
    this.locks.push(lock)
    try {
      return await work(lock)
    } finally {
      this.locks.splice(this.locks.indexOf(lock), 1)
      release()
    }
  }

  /** Wait for the browser to finish releasing the locks whose callbacks have just returned. */
  async released(): Promise<void> {
    await Promise.all(this.locks.map((lock) => lock.released))
  }

  /** What a clear of every storage type does, asked for here or in the browser's settings. */
  clear(): void {
    this.clears++
    this.failure = undefined
    this.directories.clear()
    this.local?.clear()
  }
}
