import { sameSize, type Size } from '../wm/engine/geometry'
import type { CommittedWebGpuBufferSnapshot } from './ports'
import {
  WaffleWebgpuManagerV1Error,
  WaffleWebgpuSurfaceV1RevokeReason,
  WlDisplayError,
} from './protocol/enums'
import type { PendingSurfaceState, SurfaceState } from './surface'
import { ProtocolError } from './wire'

export const NO_PRESENT_TICKET = 0

export const BufferKind = {
  Shm: 'shm',
  WebGpu: 'webgpu',
} as const

export interface WebGpuBinding {
  readonly id: number
  readonly surface: SurfaceState
  readonly bindingKey: number
  readonly resizeGeneration: number
  bound: boolean
  active: boolean
  destroyed: boolean
  lastTicket: number
  readonly publishing: Map<number, WebGpuBuffer>
  readonly liveBuffers: Set<WebGpuBuffer>
}

export interface WebGpuBuffer {
  readonly kind: typeof BufferKind.WebGpu
  readonly id: number
  readonly binding: WebGpuBinding
  readonly ticket: number
  readonly resizeGeneration: number
  readonly width: number
  readonly height: number
  destroyed: boolean
  committed: boolean
  /** The page was told to show it. */
  onPage: boolean
  abandoned: boolean
  released: boolean
  callbacks: number[]
}

export interface WebGpuManagerCallbacks {
  bindSurface(
    surfaceId: number,
    surfaceIncarnation: number,
    bindingKey: number,
    resizeGeneration: number,
  ): boolean
  unbindSurface(bindingKey: number, resizeGeneration: number): void
  bound(objectId: number, bindingId: number, resizeGeneration: number): void
  retire(callbacks: readonly number[], timestampMs?: number): void
  abandonTicket(bindingKey: number, resizeGeneration: number, ticket: number): void
  sendBufferRelease(bufferId: number): void
  sendRevoked(objectId: number, reason: number): void
  /** What the surface has committed but not applied. */
  waitingStates(surface: SurfaceState): readonly PendingSurfaceState[]
}

export class WebGpuManager {
  readonly #maxBindings: number
  readonly #callbacks: WebGpuManagerCallbacks
  readonly #bindingsBySurface = new Map<number, WebGpuBinding>()
  readonly #bindingsByKey = new Map<number, WebGpuBinding>()
  readonly #buffers = new Set<WebGpuBuffer>()
  #nextBindingKey = 1

  get bufferCount(): number {
    return this.#buffers.size
  }

  constructor(maxBindings: number, callbacks: WebGpuManagerCallbacks) {
    this.#maxBindings = maxBindings
    this.#callbacks = callbacks
  }

  get bindingPending(): boolean {
    for (const binding of this.#bindingsByKey.values()) {
      if (!binding.bound) return true
    }
    return false
  }

  acknowledge(key: number, generation: number, bindingId: number): void {
    const binding = this.#bindingsByKey.get(key)
    if (!binding || binding.bound || binding.resizeGeneration !== generation) return
    binding.bound = true
    this.#callbacks.bound(binding.id, bindingId, generation)
  }

  get activeBindingCount(): number {
    return this.#bindingsByKey.size
  }

  getBindingForSurface(surfaceId: number): WebGpuBinding | undefined {
    return this.#bindingsBySurface.get(surfaceId)
  }

  createBinding(objectId: number, surface: SurfaceState, managerObjectId: number): WebGpuBinding {
    const existing = this.#bindingsBySurface.get(surface.id)
    if (existing && !existing.destroyed) {
      throw new ProtocolError(
        managerObjectId,
        WaffleWebgpuManagerV1Error.AlreadyConstructed,
        `surface ${surface.id} already has a waffle_webgpu_surface_v1`,
      )
    }
    if (this.#bindingsByKey.size >= this.#maxBindings) {
      throw new ProtocolError(
        managerObjectId,
        WlDisplayError.NoMemory,
        `webgpu binding quota ${this.#maxBindings} exceeded`,
      )
    }
    const bindingKey = this.#nextBindingKey++
    const resizeGeneration = surface.resizeGeneration
    const admitted = this.#callbacks.bindSurface(
      surface.id,
      surface.incarnation,
      bindingKey,
      resizeGeneration,
    )
    if (!admitted) {
      throw new ProtocolError(
        managerObjectId,
        WaffleWebgpuManagerV1Error.Ineligible,
        `surface ${surface.id} is not eligible for WebGPU binding`,
      )
    }
    const binding: WebGpuBinding = {
      id: objectId,
      surface,
      bindingKey,
      resizeGeneration,
      active: true,
      destroyed: false,
      lastTicket: NO_PRESENT_TICKET,
      bound: false,
      publishing: new Map(),
      liveBuffers: new Set(),
    }
    this.#bindingsBySurface.set(surface.id, binding)
    this.#bindingsByKey.set(bindingKey, binding)
    return binding
  }

  redeemTicket(
    bufferId: number,
    binding: WebGpuBinding,
    ticket: number,
    resizeGeneration: number,
    width: number,
    height: number,
  ): WebGpuBuffer {
    // A request can cross the server's revoked event. The new ID still belongs to
    // the client, but the buffer must never reach the display.
    if (binding.active) this.#acceptTicket(binding, ticket, resizeGeneration, width, height)
    const buffer: WebGpuBuffer = {
      kind: BufferKind.WebGpu,
      id: bufferId,
      binding,
      ticket,
      resizeGeneration,
      width,
      height,
      destroyed: false,
      committed: false,
      onPage: false,
      abandoned: !binding.active,
      released: false,
      callbacks: [],
    }
    this.#buffers.add(buffer)
    if (binding.active) binding.liveBuffers.add(buffer)
    return buffer
  }

  #acceptTicket(
    binding: WebGpuBinding,
    ticket: number,
    resizeGeneration: number,
    width: number,
    height: number,
  ): void {
    if (ticket === NO_PRESENT_TICKET || width === 0 || height === 0) {
      throw new ProtocolError(
        binding.id,
        WaffleWebgpuManagerV1Error.InvalidTicket,
        `invalid WebGPU ticket ${ticket} or size ${width}x${height}`,
      )
    }
    if (!binding.bound) {
      throw new ProtocolError(
        binding.id,
        WaffleWebgpuManagerV1Error.Ineligible,
        `WebGPU binding ${binding.bindingKey} is not bound`,
      )
    }
    if (resizeGeneration !== binding.resizeGeneration) {
      throw new ProtocolError(
        binding.id,
        WaffleWebgpuManagerV1Error.StaleGeneration,
        `stale resize generation ${resizeGeneration} (expected ${binding.resizeGeneration})`,
      )
    }
    if (ticket <= binding.lastTicket) {
      throw new ProtocolError(
        binding.id,
        WaffleWebgpuManagerV1Error.InvalidTicket,
        `ticket ${ticket} was already redeemed on binding ${binding.bindingKey}`,
      )
    }
    binding.lastTicket = ticket
  }

  abandonExplicitTicket(binding: WebGpuBinding, ticket: number, resizeGeneration: number): void {
    if (
      !binding.bound ||
      !binding.active ||
      resizeGeneration !== binding.resizeGeneration ||
      ticket === NO_PRESENT_TICKET
    )
      return
    for (const buf of binding.liveBuffers) {
      if (buf.ticket === ticket && !buf.committed && !buf.abandoned) {
        buf.abandoned = true
        this.#callbacks.abandonTicket(binding.bindingKey, buf.resizeGeneration, ticket)
        return
      }
    }
    if (ticket > binding.lastTicket) {
      binding.lastTicket = ticket
      this.#callbacks.abandonTicket(binding.bindingKey, resizeGeneration, ticket)
    }
  }

  validateBufferForSurface(buffer: WebGpuBuffer, surface: SurfaceState): void {
    if (buffer.binding.surface !== surface) {
      throw new ProtocolError(
        surface.id,
        WaffleWebgpuManagerV1Error.InvalidSurface,
        `WebGPU buffer ${buffer.id} belongs to surface ${buffer.binding.surface.id}, not ${surface.id}`,
      )
    }
  }

  commitBuffer(buffer: WebGpuBuffer, attached: boolean): void {
    const { binding } = buffer
    const surface = binding.surface
    if (!attached) {
      if (!binding.publishing.has(buffer.ticket)) return
      const callbacks = surface.committedFrameCallbacks
      surface.publishingCallbacks += callbacks.length
      for (const id of callbacks) buffer.callbacks.push(id)
      surface.committedFrameCallbacks = []
      return
    }
    if (!binding.active || buffer.committed || buffer.abandoned) {
      throw new ProtocolError(
        binding.id,
        WaffleWebgpuManagerV1Error.InvalidTicket,
        'Ticket unavailable',
      )
    }
    buffer.committed = true
    buffer.callbacks = surface.committedFrameCallbacks
    surface.committedFrameCallbacks = []
    surface.publishingCallbacks += buffer.callbacks.length
    binding.publishing.set(buffer.ticket, buffer)
  }

  /** The page is told to show the frame now. */
  passOn({ bindingKey, ticket }: CommittedWebGpuBufferSnapshot): void {
    const buffer = this.#bindingsByKey.get(bindingKey)?.publishing.get(ticket)
    if (buffer) buffer.onPage = true
  }

  /**
   * Takes back a committed frame that the page never heard of, because something newer replaced it.
   * Its frame callbacks wait for that one. The client can't draw again until its ticket is free.
   */
  withdraw({
    bindingKey,
    ticket,
  }: Pick<CommittedWebGpuBufferSnapshot, 'bindingKey' | 'ticket'>): void {
    const binding = this.#bindingsByKey.get(bindingKey)
    const buffer = binding?.publishing.get(ticket)
    if (!binding || !buffer || buffer.onPage) return
    binding.publishing.delete(ticket)
    const { surface } = binding
    surface.publishingCallbacks -= buffer.callbacks.length
    surface.committedFrameCallbacks = buffer.callbacks.concat(surface.committedFrameCallbacks)
    buffer.callbacks = []
    if (buffer.destroyed) this.#buffers.delete(buffer)
    this.#release(buffer)
    this.#callbacks.abandonTicket(bindingKey, buffer.resizeGeneration, ticket)
  }

  published(key: number, generation: number, ticket: number, timestampMs: number): void {
    const binding = this.#bindingsByKey.get(key)
    const buffer = binding?.publishing.get(ticket)
    if (!binding || !buffer || generation !== binding.resizeGeneration) return
    binding.publishing.delete(ticket)
    this.#finishPublication(buffer, timestampMs)
  }

  #finishPublication(buffer: WebGpuBuffer, timestampMs: number): void {
    const surface = buffer.binding.surface
    surface.publishingCallbacks -= buffer.callbacks.length
    if (buffer.destroyed) this.#buffers.delete(buffer)
    this.#release(buffer)
    this.#callbacks.retire(buffer.callbacks, surface.destroyed ? undefined : timestampMs)
    buffer.callbacks = []
  }

  #release(buffer: WebGpuBuffer): void {
    if (buffer.released || buffer.destroyed || buffer.binding.surface.destroyed) return
    buffer.released = true
    this.#callbacks.sendBufferRelease(buffer.id)
  }

  discardRevokedAttachment(state: PendingSurfaceState): void {
    const buffer = state.pendingBuffer
    if (buffer?.kind !== BufferKind.WebGpu || buffer.binding.active) return
    state.pendingBuffer = null
    state.attachChanged = false
    state.lostFrame = { width: buffer.width, height: buffer.height }
    state.surfaceDamage = []
    state.bufferDamage = []
    this.#release(buffer)
    this.#callbacks.retire(state.frameCallbacks, Math.round(performance.now()))
    state.frameCallbacks = []
  }

  replaceAttachment(buffer: WebGpuBuffer): void {
    if (buffer.binding.active) this.abandonPendingBuffer(buffer)
    else this.#release(buffer)
  }

  abandonPendingBuffer(buffer: WebGpuBuffer): void {
    if (buffer.committed || buffer.abandoned) return
    buffer.abandoned = true
    this.#callbacks.abandonTicket(buffer.binding.bindingKey, buffer.resizeGeneration, buffer.ticket)
  }

  destroyBuffer(buffer: WebGpuBuffer): void {
    if (buffer.destroyed) return
    buffer.destroyed = true
    if (!buffer.binding.publishing.has(buffer.ticket)) this.#buffers.delete(buffer)
    buffer.binding.liveBuffers.delete(buffer)
    this.abandonPendingBuffer(buffer)
  }

  /**
   * The client agreed to a size for its window, which ends the binding if it has to draw at
   * another size for that. `current` is the size of the window, if it has drawn one. A client may
   * have picked that size itself, so one that is asked for the same as before has no news either.
   */
  resize(surface: SurfaceState, { width, height }: Size, current: Size | null): void {
    if (width <= 0 || height <= 0) return
    const asked = surface.configuredSize
    const next = { width, height, isAnswered: false }
    surface.configuredSize = next
    const drawsAt = asked && !asked.isAnswered ? asked : current
    if (!drawsAt || sameSize(drawsAt, next) || (asked && sameSize(asked, next))) return
    surface.resizeGeneration++
    const binding = this.#bindingsBySurface.get(surface.id)
    if (binding) this.revokeBinding(binding.bindingKey, WaffleWebgpuSurfaceV1RevokeReason.Resized)
  }

  revokeBinding(
    bindingKey: number,
    reason: number = WaffleWebgpuSurfaceV1RevokeReason.SurfaceLost,
  ): boolean {
    const binding = this.#bindingsByKey.get(bindingKey)
    if (!binding || !binding.active) return false
    this.#deactivateBinding(binding)
    if (!binding.destroyed) {
      this.#callbacks.sendRevoked(binding.id, reason)
    }
    return true
  }

  destroyBinding(binding: WebGpuBinding): void {
    if (binding.destroyed) return
    binding.destroyed = true
    this.#deactivateBinding(binding)
  }

  snapshotBuffer(buffer: WebGpuBuffer): CommittedWebGpuBufferSnapshot {
    return {
      bufferId: buffer.id,
      bindingKey: buffer.binding.bindingKey,
      ticket: buffer.ticket,
      resizeGeneration: buffer.resizeGeneration,
      width: buffer.width,
      height: buffer.height,
    }
  }

  disposeAll(): void {
    this.#buffers.clear()
    for (const binding of this.#bindingsByKey.values()) {
      binding.destroyed = true
      this.#deactivateBinding(binding)
    }
  }

  #deactivateBinding(binding: WebGpuBinding): void {
    if (!binding.active) return
    binding.active = false
    this.#bindingsByKey.delete(binding.bindingKey)
    this.#bindingsBySurface.delete(binding.surface.id)
    const now = Math.round(performance.now())
    for (const buffer of binding.publishing.values()) this.#finishPublication(buffer, now)
    binding.publishing.clear()
    for (const state of this.#callbacks.waitingStates(binding.surface)) {
      this.discardRevokedAttachment(state)
    }
    for (const buf of binding.liveBuffers) {
      this.abandonPendingBuffer(buf)
    }
    binding.liveBuffers.clear()
    this.#callbacks.unbindSurface(binding.bindingKey, binding.resizeGeneration)
  }
}
