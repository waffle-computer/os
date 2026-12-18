import { WlSurfaceRequest } from '../../../src/compositor/index'
import type { FuzzGpu } from './fuzz-gpu'
import type { Page } from './page-harness'
import type { Random } from './seeded-random'
import { createBuffer, destroyBuffer, NO_BUFFER, surface } from './worker-client'

interface Buffer {
  /** The surface that a WebGPU buffer belongs to. The client may attach an SHM buffer anywhere. */
  readonly gpuOf: number | null
  readonly size: number
  attached: number
}

/** The requests that give a surface its next buffer, and what the model is to know of it. */
export interface Attached {
  readonly size: number | null | undefined
  readonly ticket?: number
  readonly requests: readonly Uint8Array[]
}

/** The buffers of the random client. */
export class FuzzBuffers {
  readonly #page: Page
  readonly #gpu: FuzzGpu
  readonly #random: Random
  readonly #newId: () => number
  readonly #buffers = new Map<number, Buffer>()

  constructor(page: Page, gpu: FuzzGpu, random: Random, newId: () => number) {
    this.#page = page
    this.#gpu = gpu
    this.#random = random
    this.#newId = newId
  }

  /** Attaches a square buffer of this size, or `null`, or leaves the surface with what it has. */
  attach(surfaceId: number, size: number | null | undefined): Attached {
    if (size === undefined) return { size, requests: [] }
    if (size === null) {
      return { size, requests: [surface(surfaceId, WlSurfaceRequest.Attach, [NO_BUFFER, 0, 0])] }
    }
    if (this.#gpu.isUsedBy(surfaceId)) {
      const ticket = this.#newId()
      this.#buffers.set(ticket, { gpuOf: surfaceId, size, attached: 1 })
      return { size, ticket, requests: this.#gpu.attach(surfaceId, ticket, size) }
    }
    const used = this.#random.chance(0.15) ? this.#pickUsed() : undefined
    if (used !== undefined) return this.#attachShm(surfaceId, used, this.#random.chance(0.5))
    const buffer = this.#newId()
    this.#buffers.set(buffer, { gpuOf: null, size, attached: 0 })
    const { requests } = this.#attachShm(surfaceId, buffer)
    return { size, requests: [createBuffer(buffer, size)].concat(requests) }
  }

  /** Destroys the WebGPU buffers of a surface, which go with it. */
  dropOf(surfaceId: number): readonly Uint8Array[] {
    const own = Array.from(this.#buffers).flatMap(([id, { gpuOf }]) =>
      gpuOf === surfaceId ? id : [],
    )
    for (const id of own) this.#buffers.delete(id)
    return own.map(destroyBuffer)
  }

  /** No buffer is released twice for one attach. A client destroys one after its release. */
  dropReleased(): readonly Uint8Array[] {
    const released = Array.from(this.#buffers).flatMap(([id, { attached }]) => {
      const count = this.#page.releases(id)
      if (count > attached) throw new Error(`buffer ${id} was released ${count} times`)
      return count > 0 ? id : []
    })
    for (const id of released) this.#buffers.delete(id)
    return released.map(destroyBuffer)
  }

  unreleased(): readonly number[] {
    return Array.from(this.#buffers.keys()).filter((id) => this.#page.releases(id) === 0)
  }

  /** All frames of one size look the same, so a buffer used before needs no damage. */
  #attachShm(surfaceId: number, id: number, isDamaged = true): Attached {
    const buffer = this.#buffers.get(id)!
    const { size } = buffer
    buffer.attached++
    const attach = surface(surfaceId, WlSurfaceRequest.Attach, [id, 0, 0])
    const damage = surface(surfaceId, WlSurfaceRequest.DamageBuffer, [0, 0, size, size])
    return { size, requests: isDamaged ? [attach, damage] : [attach] }
  }

  /** An SHM buffer that the client has attached before, perhaps to another surface. */
  #pickUsed(): number | undefined {
    const ids = Array.from(this.#buffers).flatMap(([id, { gpuOf }]) => (gpuOf === null ? id : []))
    return ids.length > 0 ? this.#random.pick(ids) : undefined
  }
}
