import type { PendingFile, RuntimeFilesystem } from '@waffle-os/runtime'
import {
  BASE,
  member,
  PYTHON,
  type Image,
  type Manifest,
  type PayloadDescriptor,
  type Unit,
} from './catalog'
import { fetchPayload, fetchUnit, SLOTS, type HydratedPayload, type Payload } from './download'
import { publish, settle, Uncertain } from './publisher'
import { fill, requestedProgram, sameIdentity, type PendingPrograms, type Target } from './pending'
import { rooted } from './disk'
import { management, retire, type Confirmation } from './ownership'
import { describe } from './storage'

const FIRST_COMMANDS: readonly string[] = ['ls', 'cat', 'echo', 'clear']
const ORDER = FIRST_COMMANDS.concat(PYTHON)
/** What downloads without a request. A program that somebody waits for downloads in every scope. */
export const Background = { None: 'none', FirstCommands: 'first-commands', All: 'all' } as const
export type Background = (typeof Background)[keyof typeof Background]
const State = { Installed: 'installed', Pending: 'pending', Failed: 'failed' } as const
const rank = (unit: Unit) => (ORDER.includes(unit.name) ? ORDER.indexOf(unit.name) : ORDER.length)
export type Exclusive = <T>(work: () => Promise<T>) => Promise<T>

interface Demand {
  units: readonly Unit[]
  signal: AbortSignal
  requested?: Target
}

// Payload-bearing units need another generation. Drain the independent fills before that switch.
export function nextFill(complete: readonly Payload[], drained: boolean) {
  const ready = complete.find((payload) => !payload.payloads?.length)
  if (ready || !drained) return ready
  return complete[0]
}

export class Provisioner {
  private controller = new AbortController()
  private queue: Unit[] = []
  private readonly active = new Set<Unit>()
  private complete: Payload[] = []
  private readonly demand = new Set<Demand>()
  private readonly payloadFetches = new Map<string, Promise<HydratedPayload>>()
  private readonly readyPayloads = new Map<string, HydratedPayload>()
  private oldestNext = false
  private publishing = false
  // A download can supply the current program and moved copies. Each fill has
  // its own identity and outcome. Only the current inventory counts for pkg.
  private jobs = new Map<Unit, Set<Target>>()
  private tasks = new Set<Promise<void>>()
  private changed = Promise.withResolvers<void>()
  private stopped = false
  private background: Background = Background.None

  constructor(
    private fs: RuntimeFilesystem,
    readonly image: Image,
    public record: Manifest,
    public held: string[],
    private pending: PendingPrograms,
    private exclusive: Exclusive,
    private fatal: (error: Error) => void,
    private onPayloads: (keys: readonly string[], record: Manifest) => void,
  ) {}

  private installed(unit: Unit) {
    return !this.pending.has(unit)
  }
  private state(unit: Unit) {
    if (this.installed(unit)) return { kind: State.Installed }
    const failure = this.pending.get(unit)?.failure
    if (!failure) return { kind: State.Pending }
    return { kind: State.Failed, reason: describe(failure.error) }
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
    const installed = total - this.pending.size
    let failed = 0
    for (const target of this.pending.values()) if (target.failure) failed++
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
  async serve(file: PendingFile, signal: AbortSignal) {
    signal.throwIfAborted()
    const { unit, target } = requestedProgram(this.image, this.pending, this.jobs, file)
    return this.wait([unit], signal, target)
  }
  resume() {
    if (!this.stopped) return
    this.stopped = false
    if (this.background === Background.None) return
    this.controller = new AbortController()
    const { signal } = this.controller
    const recovery = this.exclusive(async () => {
      signal.throwIfAborted()
      await settle(this.fs, this.record, signal)
      if (!signal.aborted) this.scheduleMissing()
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
  start(scope: Background) {
    this.background = scope
    if (this.stopped) return
    this.renew()
    this.scheduleMissing()
  }
  private renew() {
    if (this.controller.signal.aborted) this.controller = new AbortController()
  }
  private enqueue(unit: Unit, target: Target) {
    const job = this.jobs.get(unit)
    if (job) {
      job.add(target)
      return
    }
    this.jobs.set(unit, new Set([target]))
    this.queue.push(unit)
  }
  private scheduleMissing() {
    for (const [unit, target] of this.pending)
      if (!target.failure && this.inBackground(unit)) this.enqueue(unit, target)
    this.queue.sort((a, b) => rank(a) - rank(b))
    this.enqueueDemanded()
    this.schedule()
  }
  private inBackground(unit: Unit) {
    if (this.background === Background.FirstCommands) return FIRST_COMMANDS.includes(unit.name)
    return this.background === Background.All
  }
  /** A library switch can give a program that somebody waits for a new inode. */
  private enqueueDemanded() {
    const demanded: Unit[] = []
    for (const { units, signal, requested } of this.demand) {
      if (signal.aborted) continue
      for (const unit of units) {
        const target = requested ?? this.pending.get(unit)
        if (!target || target.filled || target.failure) continue
        this.enqueue(unit, target)
        demanded.push(unit)
      }
    }
    this.promote(demanded)
  }
  private demanded(unit: Unit) {
    for (const { units, signal } of this.demand)
      if (!signal.aborted && units.includes(unit)) return true
    return false
  }
  private takeNext() {
    const index = this.queue.findIndex((unit) => this.hasSlot(unit))
    return index < 0 ? undefined : this.queue.splice(index, 1)[0]
  }
  /** Background downloads never take the place of a program that somebody waits for. */
  private hasSlot(unit: Unit) {
    if (!this.demanded(unit)) return this.active.size < SLOTS
    let taken = 0
    for (const other of this.active) if (this.demanded(other)) taken++
    return taken < SLOTS
  }
  async stop() {
    this.stopped = true
    this.controller.abort()
    this.notify()
    await Promise.allSettled(this.tasks)
    this.complete = []
    this.demand.clear()
    this.payloadFetches.clear()
    this.readyPayloads.clear()
    this.oldestNext = false
    this.queue = []
    this.jobs.clear()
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
    for (let unit = this.takeNext(); unit; unit = this.takeNext()) {
      this.active.add(unit)
      this.track(this.download(unit))
    }
    if (this.publishing) return
    const oldest = nextFill(this.complete, !this.queue.length && !this.active.size)
    const demanded = this.demandedFill()
    if (!oldest && !demanded) return
    // After one bypass, pay back the oldest eligible fill when one exists, even under constant demand.
    const next = oldest && (this.oldestNext || !demanded) ? oldest : (demanded ?? oldest)!
    this.oldestNext = Boolean(oldest && next !== oldest)
    this.complete.splice(this.complete.indexOf(next), 1)
    this.publishing = true
    this.track(this.commit(next))
  }
  private demandedFill(): Payload | undefined {
    // Notification and scheduling share a turn. A failed or cancelled caller
    // may not have run its finally block yet.
    let payloadMatch: Payload | undefined
    for (const { units, signal, requested } of this.demand) {
      if (signal.aborted || units.some((unit) => (requested ?? this.pending.get(unit))?.failure))
        continue
      const match = this.findDemandedComplete(units, requested)
      if (!match) continue
      if (!match.payloads?.length) return match
      payloadMatch ??= match
    }
    return payloadMatch
  }
  private findDemandedComplete(units: readonly Unit[], requested?: Target): Payload | undefined {
    let payloadMatch: Payload | undefined
    for (const item of this.complete) {
      if (!units.includes(item.unit)) continue
      const target = requested ?? this.pending.get(item.unit)
      if (!target || target.filled || !this.jobs.get(item.unit)?.has(target)) continue
      if (!item.payloads?.length) return item
      payloadMatch ??= item
    }
    return payloadMatch
  }
  private missingPayloads(unit: Unit): readonly string[] {
    return unit.payloads.filter(
      (key) => this.record.payloads?.[key] !== this.image.payloads[key]?.sha256,
    )
  }
  private async loadPayload(
    descriptor: PayloadDescriptor,
    signal: AbortSignal,
  ): Promise<HydratedPayload | undefined> {
    if (this.record.payloads?.[descriptor.key] === descriptor.sha256) return undefined
    const ready = this.readyPayloads.get(descriptor.key)
    if (ready) return ready
    const existing = this.payloadFetches.get(descriptor.key)
    if (existing) return existing
    const task = fetchPayload(descriptor, signal)
    this.payloadFetches.set(descriptor.key, task)
    try {
      const hydrated = await task
      if (!signal.aborted && this.record.payloads?.[descriptor.key] !== descriptor.sha256) {
        this.readyPayloads.set(descriptor.key, hydrated)
      }
      return hydrated
    } finally {
      if (this.payloadFetches.get(descriptor.key) === task) {
        this.payloadFetches.delete(descriptor.key)
      }
    }
  }
  private async download(unit: Unit) {
    const { signal } = this.controller
    try {
      const result = await fetchUnit(
        this.image,
        unit,
        signal,
        this.missingPayloads(unit),
        this.pending.get(unit)?.existing,
        (descriptor, fetchSignal) => this.loadPayload(descriptor, fetchSignal),
      )
      if (!signal.aborted) this.complete.push(result)
    } catch (error) {
      if (!signal.aborted) this.failJob(unit, error)
    } finally {
      this.active.delete(unit)
      this.notify()
      this.schedule()
    }
  }
  private async commit(payload: Payload) {
    const { signal } = this.controller
    const { unit, payloads } = payload
    try {
      await this.exclusive(async () => {
        signal.throwIfAborted()
        const pendingPayloads = payloads?.filter(
          (item) => this.record.payloads?.[item.key] !== item.sha256,
        )
        if (pendingPayloads?.length) await this.publishPayloads(pendingPayloads, signal)
        if (this.missingPayloads(unit).length) {
          throw new Error('Required payloads are missing for ' + unit.name)
        }
        await this.fillTargets(payload, signal)
      })
    } catch (error) {
      if (error instanceof Uncertain) this.fatal(error)
      if (!signal.aborted) this.failJob(unit, error)
    } finally {
      this.publishing = false
      this.notify()
      this.schedule()
    }
  }
  private async fillTargets({ unit, bytes }: Payload, signal: AbortSignal) {
    const targets = this.jobs.get(unit)!
    // A second inode may join during a fill. Finish and retire each target in
    // the same turn so a retry cannot disappear into a finished job.
    for (const target of targets) {
      try {
        await rooted(this.fs, (root) => fill(root, target.identity, bytes, signal))
        target.filled = true
        if (this.pending.get(unit) === target) this.pending.delete(unit)
      } catch (error) {
        signal.throwIfAborted()
        target.failure = { error }
      }
      targets.delete(target)
      if (targets.size) this.notify()
    }
    this.jobs.delete(unit)
  }
  private async publishPayloads(payloads: readonly HydratedPayload[], signal: AbortSignal) {
    let published
    try {
      published = await publish(this.fs, {
        image: this.image,
        previous: this.record,
        payloads,
        signal,
        live: true,
      })
    } catch (error) {
      for (const item of payloads) this.readyPayloads.delete(item.key)
      throw error
    }
    const { record, pending, recheck } = published
    for (const [unit, next] of pending) {
      const prior = this.pending.get(unit)
      if (prior && sameIdentity(prior.identity, next.identity)) {
        pending.set(unit, prior)
        continue
      }
      // A guest may already have requested this inode while the switch was in progress.
      for (const target of this.jobs.get(unit) ?? []) {
        if (sameIdentity(target.identity, next.identity)) pending.set(unit, target)
      }
    }
    this.record = record
    this.pending = pending
    const materialized: string[] = []
    for (const item of payloads) {
      if (record.payloads?.[item.key] !== item.sha256) continue
      this.readyPayloads.delete(item.key)
      materialized.push(item.key)
    }
    this.scheduleMissing()
    if (materialized.length) this.onPayloads(materialized, record)
    signal.throwIfAborted()
    await settle(this.fs, this.record, signal, recheck)
    this.held = await rooted(this.fs, (root) => management(root, this.record.generation))
  }
  private failJob(unit: Unit, error: unknown) {
    for (const target of this.jobs.get(unit)!) target.failure = { error }
    this.jobs.delete(unit)
  }
  private failPass(error: unknown) {
    for (const target of this.pending.values()) target.failure = { error }
    for (const unit of this.jobs.keys()) this.failJob(unit, error)
    this.queue = []
    this.complete = []
    this.demand.clear()
    this.payloadFetches.clear()
    this.readyPayloads.clear()
    this.oldestNext = false
    this.controller.abort(error)
  }
  private promote(units: readonly Unit[]) {
    const front: Unit[] = []
    for (const unit of units) {
      const index = this.queue.indexOf(unit)
      if (index < 0) continue
      this.queue.splice(index, 1)
      front.push(unit)
    }
    if (!front.length) return
    front.sort((a, b) => rank(a) - rank(b))
    this.queue = front.concat(this.queue)
  }
  // Package installs follow the selected image. A guest always waits for its own inode.
  private waiting(units: readonly Unit[], requested?: Target) {
    let missing = false
    for (const unit of units) {
      const target = requested ?? this.pending.get(unit)
      if (!target || target.filled) continue
      if (target.failure) throw target.failure.error
      missing = true
    }
    return missing
  }
  async wait(units: readonly Unit[], signal: AbortSignal, requested?: Target) {
    signal.throwIfAborted()
    if (!requested && units.every((unit) => this.installed(unit))) return
    if (this.stopped) throw new Error('Installation paused.')
    this.renew()
    for (const unit of units) {
      const target = requested ?? this.pending.get(unit)
      if (!target) continue
      target.failure = undefined
      this.enqueue(unit, target)
    }
    this.promote(units)
    const cancelled = Promise.withResolvers<void>()
    const stop = () => cancelled.resolve()
    signal.addEventListener('abort', stop, { once: true })
    const demand = { units, signal, requested }
    this.demand.add(demand)
    try {
      this.schedule()
      while (this.waiting(units, requested)) {
        signal.throwIfAborted()
        if (this.stopped) throw new Error('Installation stopped.')
        await Promise.race([this.changed.promise, cancelled.promise])
      }
    } finally {
      this.demand.delete(demand)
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
