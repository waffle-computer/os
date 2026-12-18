import type {
  DisplayHostGpuBinding,
  DisplayHostGpuClient,
  DisplayHostSurface,
} from '../session/wayland'
import type { GpuKey, GpuTarget } from './ports'
import { WaffleWebgpuSurfaceV1RevokeReason as Reason } from './protocol/enums'
import { surfaceKey } from './surface-turns'
import { WorkerInType, type WorkerInMessage, type SurfaceCommitPayload } from './worker-protocol'

interface OpenClient {
  readonly client: DisplayHostGpuClient
  readonly revoke: () => void
}

interface Reservation {
  readonly target: GpuTarget
  readonly client: DisplayHostGpuClient
  binding?: DisplayHostGpuBinding
}

function keyOf(key: GpuKey): string {
  return `${key.connectionGen}:${key.bindingKey}:${key.resizeGeneration}`
}

function targetKey(target: GpuTarget): string {
  return surfaceKey(target.connectionGen, target.surfaceId, target.surfaceIncarnation)
}

export class GpuHost {
  readonly #clients = new Map<number, OpenClient>()
  readonly #reservations = new Map<string, Reservation>()
  readonly #transitions = new Map<string, Promise<void>>()

  constructor(
    private readonly post: (msg: WorkerInMessage) => void,
    private readonly mount: (target: GpuTarget) => Promise<DisplayHostSurface | undefined>,
  ) {}

  opened(client: DisplayHostGpuClient): void {
    const { pid, signal } = client
    const previous = this.#clients.get(pid)
    if (signal.aborted || previous?.client === client) return
    if (previous && previous.client.generation > client.generation) return
    previous?.revoke()
    const revoke = () => {
      signal.removeEventListener('abort', revoke)
      this.#clients.delete(pid)
      for (const entry of this.#reservations.values()) {
        if (entry.client === client) this.#revoke(entry, Reason.GrantRevoked)
      }
    }
    this.#clients.set(pid, { client, revoke })
    signal.addEventListener('abort', revoke, { once: true })
  }

  /** Live and pending WebGPU bindings across all clients. */
  get bindingCount(): number {
    return this.#reservations.size
  }

  bind(target: GpuTarget): void {
    const { peer } = target
    const client = this.#clients.get(peer.pid)?.client
    if (!client || client.signal.aborted || client.generation !== peer.generation) {
      this.post({ ...target, type: WorkerInType.GpuRevoked, reason: Reason.GrantRevoked })
      return
    }
    const entry: Reservation = { target, client }
    this.#reservations.set(keyOf(target), entry)
    this.#transition(target, () => this.#bind(entry))
  }

  // Rebinding the same canvas must wait for removal on the ordered display port.
  #transition(target: GpuTarget, work: () => Promise<void>): void {
    const key = targetKey(target)
    const previous = this.#transitions.get(key) ?? Promise.resolve()
    const next = previous.then(work).finally(() => {
      if (this.#transitions.get(key) === next) this.#transitions.delete(key)
    })
    this.#transitions.set(key, next)
  }

  async #bind(entry: Reservation): Promise<void> {
    const { target, client } = entry
    if (!this.#live(entry)) return
    try {
      const surface = await this.mount(target)
      if (!this.#live(entry)) return
      if (!surface) return this.#revoke(entry, Reason.SurfaceLost)
      const binding = await client.bind(surface, target.resizeGeneration)
      if (!this.#live(entry)) return await binding.dispose()
      entry.binding = binding
      if (binding.resizeGeneration !== target.resizeGeneration)
        return this.#revoke(entry, Reason.SurfaceLost)
      this.post({ ...target, type: WorkerInType.GpuBound, bindingId: binding.id })
    } catch {
      this.#revoke(entry, Reason.SurfaceLost)
    }
  }

  #live(entry: Reservation): boolean {
    return this.#reservations.get(keyOf(entry.target)) === entry
  }

  /**
   * Returns whether the frame got on screen. It may also do so just before its binding ends, and
   * then the page keeps it, but the worker has written it off.
   */
  async commit(
    payload: Pick<
      SurfaceCommitPayload,
      'connectionGen' | 'surfaceId' | 'surfaceIncarnation' | 'gpu'
    >,
  ): Promise<boolean> {
    const { gpu, connectionGen } = payload
    if (!gpu) return false
    const entry = this.#reservations.get(keyOf({ ...gpu, connectionGen }))
    if (!entry?.binding) return false
    const { target } = entry
    if (
      payload.surfaceId !== target.surfaceId ||
      payload.surfaceIncarnation !== target.surfaceIncarnation
    )
      return false
    try {
      await entry.binding.commit(gpu.ticket)
      if (!this.#live(entry)) return true
      this.post({
        ...target,
        type: WorkerInType.GpuPublished,
        ticket: gpu.ticket,
        timestampMs: Math.round(performance.now()),
      })
      return true
    } catch {
      this.#revoke(entry, Reason.SurfaceLost)
      return false
    }
  }

  async abandon(key: GpuKey, ticket: number): Promise<void> {
    const entry = this.#reservations.get(keyOf(key))
    if (!entry?.binding) return
    try {
      await entry.binding.abandon(ticket)
    } catch {
      this.#revoke(entry, Reason.SurfaceLost)
    }
  }

  unbind(key: GpuKey): void {
    const entry = this.#reservations.get(keyOf(key))
    if (!entry) return
    this.#reservations.delete(keyOf(key))
    const binding = entry.binding
    if (binding) this.#transition(entry.target, () => binding.dispose().catch(() => {}))
  }

  #revoke(entry: Reservation, reason: number): void {
    if (!this.#live(entry)) return
    this.unbind(entry.target)
    this.post({ ...entry.target, type: WorkerInType.GpuRevoked, reason })
  }

  removeSurface(key: string): void {
    for (const entry of this.#reservations.values()) {
      if (targetKey(entry.target) === key) this.#revoke(entry, Reason.SurfaceLost)
    }
  }

  disconnect(connectionGen: number): void {
    for (const { target } of this.#reservations.values()) {
      if (target.connectionGen === connectionGen) this.unbind(target)
    }
  }

  dispose(): void {
    for (const { target } of this.#reservations.values()) this.unbind(target)
    for (const { client, revoke } of this.#clients.values())
      client.signal.removeEventListener('abort', revoke)
    this.#clients.clear()
  }
}
