import {
  RuntimeAvailabilityState,
  type Runtime,
  type RuntimeAvailability,
} from '@waffle-os/runtime'

const FREE = { state: RuntimeAvailabilityState.Free } as const

/** A notification belongs to one owner. Withdrawing a listener never settles the owner. */
function notice() {
  let subscriptions = 0
  const sent = Promise.withResolvers<void>()
  async function wait(signal?: AbortSignal) {
    subscriptions++
    if (!signal) return sent.promise
    signal.throwIfAborted()
    const withdrawn = Promise.withResolvers<never>()
    const cancel = () => withdrawn.reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
    try {
      await Promise.race([sent.promise, withdrawn.promise])
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }
  return { wait, send: sent.resolve, count: () => subscriptions }
}

export class ControlledOwner {
  private readonly change = notice()
  private readonly releaseNotice = notice()
  snapshot: RuntimeAvailability = {
    state: RuntimeAvailabilityState.Held,
    changed: this.change.wait,
    released: this.releaseNotice.wait,
  }
  readonly stopping = Promise.withResolvers<void>()
  stops = 0

  constructor(private readonly teardown?: () => Promise<void>) {}

  get releaseSubscriptions() {
    return this.releaseNotice.count()
  }

  unavailable(error: Error) {
    this.snapshot = {
      state: RuntimeAvailabilityState.Unavailable,
      error,
      released: this.releaseNotice.wait,
    }
    this.change.send()
  }

  release() {
    this.snapshot = FREE
    this.releaseNotice.send()
    this.change.send()
  }

  /** A failed call and actual release can be driven separately, including a later host retry. */
  stop = () => this.release()

  readonly dispose = async () => {
    this.stops++
    this.stopping.resolve()
    try {
      await this.teardown?.()
    } finally {
      this.stop()
    }
  }
}

export function runtimePage(runtime: Runtime) {
  // Ordinary disposal errors are reported after release. A test can hold the claim past that call.
  const newOwner = () => new ControlledOwner(() => runtime.dispose())
  const first = newOwner()
  let current: ControlledOwner | undefined
  const read = () => current?.snapshot ?? FREE
  const claim = (owner: ControlledOwner) => {
    if (read().state !== RuntimeAvailabilityState.Free)
      throw new Error('A live page runtime already owns this page')
    current = owner
  }
  const factory: { calls: number; failure?: Error } = { calls: 0 }
  const create = () => {
    factory.calls++
    const owner = factory.calls === 1 ? first : newOwner()
    claim(owner)
    if (factory.failure) throw factory.failure
    return { ...runtime, dispose: owner.dispose }
  }
  return { read, create, factory, first, claim }
}
