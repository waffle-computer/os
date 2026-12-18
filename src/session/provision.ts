import type { RuntimeFilesystem } from '@waffle-os/runtime'
import { BASE, BootFamily, PYTHON, member, type Image, type Manifest, type Unit } from './catalog'
import { fetchUnit, SLOTS, type Payload } from './download'
import { publish, settle, Uncertain } from './publisher'
import { rooted } from './disk'
import { management, retire, type Confirmation } from './ownership'
import { describe } from './storage'

const PRIORITY: readonly string[] = [
  BootFamily.Init,
  BootFamily.Hostctl,
  BootFamily.Bash,
  BootFamily.Dash,
  'ls',
  'cat',
  'echo',
  'clear',
]
const FIRST = PRIORITY.concat(PYTHON)
// Coalesce nearby responses, but don't tie publication to a stalled peer.
const BATCH_WINDOW_MS = 16
const State = { Installed: 'installed', Pending: 'pending', Failed: 'failed' } as const
const rank = (unit: Unit) => (FIRST.includes(unit.name) ? FIRST.indexOf(unit.name) : FIRST.length)
export type Exclusive = <T>(work: () => Promise<T>) => Promise<T>

/**
 * The downloaded units the next commit publishes. Publishing the Python standard library takes
 * seconds, and a command waiting on a unit in the same commit would wait for all of it. So
 * Python publishes alone, after every other unit has been downloaded and published.
 */
export function nextBatch(complete: readonly Payload[], drained: boolean): readonly Payload[] {
  const rest = complete.filter((payload) => payload.unit.name !== PYTHON)
  if (rest.length || !drained) return rest
  return complete
}

export class Provisioner {
  private controller = new AbortController()
  private queue: Unit[] = []
  private active = 0
  private complete: Payload[] = []
  private publishing = false
  private failures = new Map<string, unknown>()
  private tasks = new Set<Promise<void>>()
  private changed = Promise.withResolvers<void>()
  private stopped = false
  private automatic = false
  private batch?: ReturnType<typeof setTimeout>
  private priority = false
  uncertain = false

  constructor(
    private fs: RuntimeFilesystem,
    readonly image: Image,
    public record: Manifest,
    public held: string[],
    private exclusive: Exclusive,
    private fatal: (error: Error) => void,
    private onCommit?: (units: readonly Unit[]) => void,
  ) {}

  installed(unit: Unit) {
    return this.record.installed.includes(unit.name)
  }
  private state(unit: Unit) {
    if (this.installed(unit)) return { kind: State.Installed }
    if (!this.failures.has(unit.name)) return { kind: State.Pending }
    return { kind: State.Failed, reason: describe(this.failures.get(unit.name)) }
  }
  list() {
    return this.image.units.map((unit) => ({
      name: unit.name,
      package: unit.family,
      path: unit.name === PYTHON ? unit.links[0]!.path : unit.file.path,
      aliases: unit.links.slice(unit.name === PYTHON ? 1 : 0).map((l) => l.path),
      state: this.state(unit),
    }))
  }
  status() {
    const total = this.image.units.length
    const installed = this.record.installed.length
    const failed = this.failures.size
    return {
      total,
      installed,
      failed,
      pending: total - installed - failed,
      image: this.image.id,
      generation: this.record.generation,
      held: this.held,
    }
  }
  /**
   * Synchronously install boot-critical units in one atomic commit before PID 1 starts.
   * Instant no-op on warm boot when all required units are already present in `record`.
   */
  async installBootUnits(units: readonly Unit[], signal: AbortSignal): Promise<void> {
    const missing = units.filter((unit) => !this.installed(unit))
    if (!missing.length) return
    const additions: Payload[] = []
    const pending = missing.slice()
    const stop = new AbortController()
    const joined = AbortSignal.any([signal, stop.signal])
    const worker = async () => {
      while (pending.length && !joined.aborted) {
        const unit = pending.shift()!
        additions.push(await fetchUnit(this.image, unit, joined))
      }
    }
    await Promise.allSettled(
      Array.from({ length: Math.min(SLOTS, missing.length) }, () =>
        worker().catch((error) => stop.abort(error)),
      ),
    )
    joined.throwIfAborted()
    await this.exclusive(async () => {
      signal.throwIfAborted()
      this.record = await publish(this.fs, {
        image: this.image,
        previous: this.record,
        additions,
        signal,
      })
      await this.afterPublish(additions, signal)
    })
  }
  private async afterPublish(additions: readonly Payload[], signal: AbortSignal): Promise<void> {
    this.onCommit?.(additions.map((item) => item.unit))
    this.notify()
    if (signal.aborted) return
    await settle(this.fs, this.record, signal)
    this.held = await rooted(this.fs, (root) => management(root, this.record.generation))
  }
  resume() {
    if (!this.stopped) return
    this.stopped = false
    if (!this.automatic) return
    this.controller = new AbortController()
    const { signal } = this.controller
    // A wait during recovery can retry a failure and take it out of the failure map.
    const missing = this.missing()
    const recovery = this.exclusive(async () => {
      signal.throwIfAborted()
      await settle(this.fs, this.record, signal)
      if (!signal.aborted) this.scheduleMissing(missing)
    })
    this.track(
      recovery.catch((error) => {
        if (!signal.aborted) {
          this.failPass(error)
          this.notify()
        }
      }),
    )
  }
  start() {
    if (this.stopped || this.automatic) return
    this.automatic = true
    this.scheduleMissing(this.missing())
  }
  private missing() {
    return this.image.units.filter((unit) => !this.installed(unit) && !this.failures.has(unit.name))
  }
  private scheduleMissing(missing: Unit[]) {
    this.queue = this.queue.concat(missing)
    this.queue.sort((a, b) => rank(a) - rank(b))
    this.priority = this.queue.some((unit) => PRIORITY.includes(unit.name))
    this.schedule()
  }
  async stop() {
    this.stopped = true
    clearTimeout(this.batch)
    this.batch = undefined
    this.controller.abort()
    this.notify()
    await Promise.allSettled(this.tasks)
    this.complete = []
    this.queue = []
  }
  private notify() {
    this.changed.resolve()
    this.changed = Promise.withResolvers<void>()
  }
  private track(task: Promise<void>) {
    this.tasks.add(task)
    void task.finally(() => this.tasks.delete(task))
  }
  private schedule() {
    if (this.stopped || this.controller.signal.aborted) return
    while (this.queue.length && this.active < SLOTS) {
      if (this.priority && !PRIORITY.includes(this.queue[0]!.name)) break
      this.active++
      this.track(this.download(this.queue.shift()!))
    }
    if (this.publishing || this.batch !== undefined) return
    if (this.priority && !this.active && !this.complete.length) {
      this.priority = false
      this.schedule()
      return
    }
    if (!this.ready().length) return
    this.batch = setTimeout(() => {
      this.batch = undefined
      this.publishing = true
      this.track(this.commit())
    }, BATCH_WINDOW_MS)
  }
  private ready() {
    return nextBatch(this.complete, !this.queue.length && !this.active)
  }
  private async download(unit: Unit) {
    const { signal } = this.controller
    try {
      const result = await fetchUnit(this.image, unit, signal)
      if (!signal.aborted) this.complete.push(result)
    } catch (error) {
      if (!signal.aborted) this.failures.set(unit.name, error)
    } finally {
      this.active--
      this.notify()
      this.schedule()
    }
  }
  private async commit() {
    const { signal } = this.controller
    try {
      await this.exclusive(async () => {
        signal.throwIfAborted()
        const additions = this.ready()
        this.complete = this.complete.filter((p) => !additions.includes(p))
        if (!additions.length) return
        this.record = await publish(this.fs, {
          image: this.image,
          previous: this.record,
          additions,
          signal,
        })
        this.priority = false
        await this.afterPublish(additions, signal)
      })
    } catch (error) {
      if (error instanceof Uncertain) {
        this.uncertain = true
        this.fatal(error)
      }
      if (!signal.aborted) this.failPass(error)
    } finally {
      this.publishing = false
      this.notify()
      this.schedule()
    }
  }
  private failPass(error: unknown) {
    for (const unit of this.image.units)
      if (!this.installed(unit)) this.failures.set(unit.name, error)
    this.queue = []
    this.complete = []
    this.controller.abort(error)
  }
  private promote(units: readonly Unit[]) {
    const front: Unit[] = []
    for (const unit of units) {
      if (this.installed(unit)) continue
      const index = this.queue.indexOf(unit)
      if (index >= 0) this.queue.splice(index, 1)
      if (this.failures.delete(unit.name) || index >= 0) front.push(unit)
    }
    if (!front.length) return
    front.sort((a, b) => rank(a) - rank(b))
    this.queue = front.concat(this.queue)
    if (this.priority && front.some((unit) => !PRIORITY.includes(unit.name))) this.priority = false
  }
  private checkPending(units: readonly Unit[], signal: AbortSignal) {
    signal.throwIfAborted()
    if (this.stopped) throw new Error('Installation stopped.')
    const failed = units.find((unit) => this.failures.has(unit.name))
    if (failed) throw this.failures.get(failed.name)
  }
  async wait(units: readonly Unit[], signal: AbortSignal) {
    signal.throwIfAborted()
    if (units.every((unit) => this.installed(unit))) return
    if (this.stopped) throw new Error('Installation paused.')
    if (this.controller.signal.aborted) {
      this.controller = new AbortController()
      this.priority = false
    }
    if (!this.automatic) this.start()
    this.promote(units)
    this.schedule()
    const cancelled = Promise.withResolvers<void>()
    const stop = () => cancelled.resolve()
    signal.addEventListener('abort', stop, { once: true })
    try {
      while (!units.every((unit) => this.installed(unit))) {
        this.checkPending(units, signal)
        await Promise.race([this.changed.promise, cancelled.promise])
      }
    } finally {
      signal.removeEventListener('abort', stop)
    }
  }
  install(name: string, signal: AbortSignal) {
    const units = this.image.units.filter(
      (unit) =>
        unit.family === name ||
        (name === BASE && unit.base) ||
        unit.name === name ||
        member(unit, name) ||
        unit.links.some((link) => link.path.split('/').at(-1) === name),
    )
    if (!units.length) throw new Error('Unknown package or program: ' + name)
    return this.wait(units, signal)
  }
  async cleanup(signal: AbortSignal, confirm: Confirmation) {
    for (const id of this.held) {
      const removed = await rooted(this.fs, (root) =>
        retire(root, this.record, id, signal, confirm),
      )
      if (removed) this.held = this.held.filter((held) => held !== id)
    }
  }
}
