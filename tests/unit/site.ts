import type { SiteDataHost } from '../../src/session/site-data'

export const RUNNING_LOCK = 'waffle-os-running'

interface HeldLock {
  readonly name: string
  readonly shared: boolean
  readonly released: Promise<void>
}

export class Site {
  lockFailure?: Error
  readonly queued = Promise.withResolvers<void>()
  reloads = 0
  private readonly locks: HeldLock[] = []

  readonly host = {
    locks: {
      request: (name: string, options: LockOptions, work: (lock: object | null) => unknown) =>
        this.withLock({ name, shared: options.mode === 'shared' }, options, work),
    },
    reload: () => {
      this.reloads++
    },
  } as unknown as SiteDataHost

  /** An exclusive request succeeds only after the last running tab releases its lock. */
  available(): Promise<boolean> {
    return this.host.locks.request(RUNNING_LOCK, { ifAvailable: true }, (lock) => lock !== null)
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
}
