import { expect } from 'bun:test'
import { WaffleWebgpuSurfaceV1Event } from '../../../src/compositor/index'
import type { Page } from './page-harness'
import { attachGpu, bindGpu, CLIENT, commit, unbindGpu } from './worker-client'

/** Keeps the ids of each surface's painter apart, and above those of the test's own objects. */
const IDS_PER_SURFACE = 1000

/** Draws a surface with WebGPU. Its frames are square and told apart by their size. */
export class GpuPainter {
  readonly #page: Page
  readonly #surface: number
  #nextId: number
  #binding = 0
  #generation = 0
  /** The buffer of its last frame, which is also the frame's ticket. */
  lastBuffer = 0

  constructor(page: Page, surface: number) {
    this.#page = page
    this.#surface = surface
    this.#nextId = surface * IDS_PER_SURFACE
  }

  /** Takes a binding, in place of the one before. */
  async bind(): Promise<void> {
    await this.#page.send(this.rebind())
    expect(this.isBound).toBe(true)
  }

  /** Asks for a binding, in place of the one before. Frames may come once it `isBound`. */
  rebind(): readonly Uint8Array[] {
    const old = this.#binding
    this.#binding = this.#nextId++
    const bind = bindGpu(this.#binding, this.#surface)
    return old === 0 ? [bind] : [unbindGpu(old), bind]
  }

  get isBound(): boolean {
    return this.#news?.opcode === WaffleWebgpuSurfaceV1Event.Bound
  }

  /** The page has ended the binding, and shows no frame of it any more. */
  get isRevoked(): boolean {
    return this.#news?.opcode === WaffleWebgpuSurfaceV1Event.Revoked
  }

  /** The last that the client has heard of its binding. */
  get #news() {
    return this.#page.gate.events(CLIENT).findLast(({ objectId }) => objectId === this.#binding)
  }

  /** Gives up the binding, with whatever of it is not on screen yet. */
  unbind(): Uint8Array {
    const old = this.#binding
    this.#binding = 0
    return unbindGpu(old)
  }

  /** Commits a frame, with what else is to go into the same commit. */
  draw(size: number, ...state: readonly Uint8Array[]): readonly Uint8Array[] {
    return this.#attach(size).concat(state, commit(this.#surface))
  }

  /** Commits a frame whose binding has just ended, so that it never shows. */
  drawUnbound(size: number, ...state: readonly Uint8Array[]): readonly Uint8Array[] {
    return this.#attach(size).concat(state, this.unbind(), commit(this.#surface))
  }

  #attach(size: number): Uint8Array[] {
    const id = this.#nextId++
    const news = this.#news
    if (news?.opcode === WaffleWebgpuSurfaceV1Event.Bound) this.#generation = news.args[1]!
    this.lastBuffer = id
    this.#page.gpu.draw(id, size)
    return attachGpu(
      this.#binding,
      this.#surface,
      { buffer: id, ticket: id, size },
      this.#generation,
    )
  }
}
