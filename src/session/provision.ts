import type { PendingFile, RuntimeFilesystem } from '@waffle-os/runtime'
import {
  BASE,
  member,
  ProgramState,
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
import { retire, reviewRetirement, type Confirmation } from './ownership'
import { describe } from './storage'

const PRIORITY: readonly string[] = ['ls', 'cat', 'echo', 'clear']
const FIRST = PRIORITY.concat(PYTHON)
const rank = (unit: Unit) => (FIRST.includes(unit.name) ? FIRST.indexOf(unit.name) : FIRST.length)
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
  private active = 0
  private activePriority = 0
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
  private automatic = false
  private priority = false

  constructor(
    private fs: RuntimeFilesystem,
    readonly image: Image,
    public record: Manifest,
    // A process can use a saved sibling path until shutdown. Only holds from boot may retire.
    private held: readonly string[],
    private pending: PendingPrograms,
    private exclusive: Exclusive,
    private fatal: (error: Error) => void,
    private onPayloads: (keys: readonly string[], record: Manifest) => void,
  ) {}

  private installed(unit: Unit) {
    return !this.pending.has(unit)
  }
  private idle(unit: Unit, target: Target) {
    return unit.onDemand && !target.existing && !this.jobs.get(unit)?.has(target)
  }
  private state(unit: Unit) {
    const target = this.pending.get(unit)
    if (!target) return { kind: ProgramState.Installed }
    if (target.failure) return { kind: ProgramState.Failed, reason: describe(target.failure.error) }
    return { kind: this.idle(unit, target) ? ProgramState.OnDemand : ProgramState.Pending }
  }
  list() {
    return this.image.units.map((unit) => ({
      name: unit.name,
      package: unit.family,
      path: unit.file.path,
      aliases: unit.links.map((l) => l.path),
      state: this.state(unit),
    }))
  }
  status() {
    const total = this.image.units.length
    const installed = total - this.pending.size
    let failed = 0
    let onDemand = 0
    for (const [unit, target] of this.pending) {
      if (target.failure) failed++
      else if (this.idle(unit, target)) onDemand++
    }
    return {
      total,
      installed,
      failed,
      onDemand,
      pending: total - installed - failed - onDemand,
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
    if (!this.automatic) return
    this.controller = new AbortController()
    const { signal } = this.controller
    const recovery = this.exclusive(async () => {
      signal.throwIfAborted()
      await settle(this.fs, this.record, signal)
      if (!signal.aborted && this.automatic) this.scheduleMissing()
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
    this.scheduleMissing()
    if (this.held.length) this.track(this.cleanup(this.controller.signal))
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
    if (!this.automatic) return
    for (const [unit, target] of this.pending) {
      if (!target.failure && !this.idle(unit, target)) this.enqueue(unit, target)
    }
    this.queue.sort((a, b) => rank(a) - rank(b))
    this.priority = this.queue.some((unit) => PRIORITY.includes(unit.name))
    this.promoteDemanded()
    this.schedule()
  }
  private promoteDemanded() {
    if (!this.demand.size) return
    const demanded: Unit[] = []
    for (const { units, signal } of this.demand) {
      if (signal.aborted) continue
      demanded.push(...units)
    }
    if (demanded.length) this.promote(demanded)
  }
  private scheduleDemanded() {
    let added = false
    for (const { units, signal, requested } of this.demand) {
      if (signal.aborted) continue
      if (this.enqueueDemanded(units, requested)) added = true
    }
    if (added) this.schedule()
  }
  private enqueueDemanded(units: readonly Unit[], requested?: Target): boolean {
    let added = false
    for (const unit of units) {
      const target = requested ?? this.pending.get(unit)
      if (!target || target.filled || target.failure) continue
      if (this.jobs.get(unit)?.has(target)) continue
      this.enqueue(unit, target)
      added = true
    }
    return added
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
    while (this.queue.length && this.active < SLOTS) {
      if (this.priority && !PRIORITY.includes(this.queue[0]!.name)) break
      const unit = this.queue.shift()!
      this.active++
      if (PRIORITY.includes(unit.name)) this.activePriority++
      this.track(this.download(unit))
    }
    if (this.publishing) return
    const priorityQueued = this.queue.length > 0 && PRIORITY.includes(this.queue[0]!.name)
    if (
      this.priority &&
      !priorityQueued &&
      !this.activePriority &&
      !nextFill(this.complete, false)
    ) {
      this.priority = false
      this.schedule()
      return
    }
    const oldest = nextFill(this.complete, !this.queue.length && !this.active)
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
      (key) => this.record.payloads[key] !== this.image.payloads[key]?.sha256,
    )
  }
  private async loadPayload(
    descriptor: PayloadDescriptor,
    signal: AbortSignal,
  ): Promise<HydratedPayload | undefined> {
    if (this.record.payloads[descriptor.key] === descriptor.sha256) return undefined
    const ready = this.readyPayloads.get(descriptor.key)
    if (ready) return ready
    const existing = this.payloadFetches.get(descriptor.key)
    if (existing) return existing
    const task = fetchPayload(descriptor, signal)
    this.payloadFetches.set(descriptor.key, task)
    try {
      const hydrated = await task
      if (!signal.aborted && this.record.payloads[descriptor.key] !== descriptor.sha256) {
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
      this.active--
      if (PRIORITY.includes(unit.name)) this.activePriority--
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
          (item) => this.record.payloads[item.key] !== item.sha256,
        )
        if (pendingPayloads?.length) await this.publishPayloads(pendingPayloads, signal)
        if (this.missingPayloads(unit).length) {
          throw new Error('Required payloads are missing for ' + unit.name)
        }
        await this.fillTargets(payload, signal)
        this.priority = false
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
    const { record, pending } = published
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
      if (record.payloads[item.key] !== item.sha256) continue
      this.readyPayloads.delete(item.key)
      materialized.push(item.key)
    }
    if (this.automatic) this.scheduleMissing()
    this.scheduleDemanded()
    if (materialized.length) this.onPayloads(materialized, record)
    signal.throwIfAborted()
    await settle(this.fs, this.record, signal)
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
    if (this.priority && front.some((unit) => !PRIORITY.includes(unit.name))) this.priority = false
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
    if (this.controller.signal.aborted) {
      this.controller = new AbortController()
      this.priority = false
    }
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
  async cleanup(signal: AbortSignal, confirm?: Confirmation) {
    for (const id of this.held) {
      try {
        await this.cleanupHold(id, signal, confirm)
      } catch (error) {
        if (confirm) throw error
        // Leave a failed hold for pkg clean without blocking unrelated images or installs.
        if (signal.aborted) return
      }
    }
  }
  private async cleanupHold(id: string, signal: AbortSignal, confirm?: Confirmation) {
    const review = await this.exclusive(async () => {
      signal.throwIfAborted()
      if (!this.held.includes(id)) return
      return rooted(this.fs, (root) => reviewRetirement(root, this.image, this.record, id, signal))
    })
    // Publication can switch the selected image while the user reviews this hold.
    if (review?.paths.length && !(await confirm?.(review.paths))) return
    await this.exclusive(async () => {
      signal.throwIfAborted()
      if (!this.held.includes(id)) return
      await rooted(this.fs, (root) =>
        retire(root, this.image, this.record, id, signal, review?.fingerprint),
      )
      this.held = this.held.filter((held) => held !== id)
    })
  }
}
