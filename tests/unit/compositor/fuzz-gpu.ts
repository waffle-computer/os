import { WaffleWebgpuSurfaceV1Event } from '../../../src/compositor/index'
import type { Page } from './page-harness'
import type { ModelSurface, WaylandModel } from './wayland-model'
import { attachGpu, bindGpu, CLIENT, unbindGpu } from './worker-client'

interface Binding {
  readonly id: number
  /** The client has heard that it may draw. */
  isBound: boolean
  /** What it drew. */
  readonly tickets: Set<number>
}

/** What the random client draws with WebGPU: some of its surfaces, each through its own binding. */
export class FuzzGpu {
  readonly #page: Page
  readonly #model: WaylandModel
  readonly #newId: () => number
  readonly #surfaces = new Set<number>()
  readonly #bindings = new Map<number, Binding>()

  constructor(page: Page, model: WaylandModel, newId: () => number) {
    this.#page = page
    this.#model = model
    this.#newId = newId
  }

  /** From here on, the client draws the surface with WebGPU, or with SHM buffers. */
  setUse(surfaceId: number, isUsed: boolean): void {
    if (isUsed) this.#surfaces.add(surfaceId)
    else this.#surfaces.delete(surfaceId)
  }

  isUsedBy(surfaceId: number): boolean {
    return this.#surfaces.has(surfaceId)
  }

  hasBinding(surfaceId: number): boolean {
    return this.#bindings.has(surfaceId)
  }

  canDraw(surfaceId: number): boolean {
    return this.#bindings.get(surfaceId)?.isBound ?? false
  }

  bind(surfaceId: number): Uint8Array {
    const id = this.#newId()
    this.#bindings.set(surfaceId, { id, isBound: false, tickets: new Set() })
    return bindGpu(id, surfaceId)
  }

  attach(surfaceId: number, buffer: number, size: number): readonly Uint8Array[] {
    this.#page.gpu.draw(buffer, size)
    const { id, tickets } = this.#bindings.get(surfaceId)!
    tickets.add(buffer)
    return attachGpu(id, surfaceId, { buffer, ticket: buffer, size })
  }

  /** Ends the surface's binding, if it has one. */
  unbind(surfaceId: number): readonly Uint8Array[] {
    const binding = this.#bindings.get(surfaceId)
    if (!binding) return []
    this.#bindings.delete(surfaceId)
    this.#model.discardFrames(surfaceId)
    return [unbindGpu(binding.id)]
  }

  /** The client reads its events: which bindings it has got, and which it has lost. */
  listen(): void {
    const events = this.#page.gate.events(CLIENT)
    for (const [surfaceId, binding] of this.#bindings) {
      const { id } = binding
      const has = (opcode: number) =>
        events.some((event) => event.objectId === id && event.opcode === opcode)
      binding.isBound ||= has(WaffleWebgpuSurfaceV1Event.Bound)
      if (!has(WaffleWebgpuSurfaceV1Event.Revoked)) continue
      this.#bindings.delete(surfaceId)
      this.#model.discardFrames(surfaceId)
    }
  }

  /** Whether the last frame of the surface is still to show. One whose binding ended never will. */
  isOwed(surface: ModelSurface): boolean {
    const ticket = this.#model.lastTicket(surface)
    const binding = this.#bindings.get(surface.id)
    if (ticket === undefined || !binding?.tickets.has(ticket)) return false
    return !this.#page.gpu.shown.has(ticket)
  }
}
