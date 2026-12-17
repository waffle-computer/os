import { describe, expect, test } from 'bun:test'
import { PresentQueue, type Present } from '../../../src/compositor/present-queue'
import type { SurfaceCommitPayload } from '../../../src/compositor/worker-protocol'
import { makeShmCommit } from './host-harness'

const ROOT = 10
const CHILD = 11
const OTHER_CHILD = 12
const MANY = 1000

const PARTIAL = {
  fullFrame: false,
  packedRects: [{ x: 0, y: 0, width: 1, height: 1, byteOffset: 0, stride: 4 }],
} as const
const UNMAP = { unmapped: true, pixels: null } as const
const NO_DAMAGE = { pixels: null, fullFrame: false } as const

function gpuTicket(ticket: number) {
  return { bindingKey: 1, resizeGeneration: 1, ticket, width: 8, height: 8, bufferId: ticket }
}

/** Presents that settle only when told to. */
class Presents {
  readonly started: Present[] = []
  readonly refreshed: number[] = []
  readonly #running: (() => void)[] = []
  readonly queue = new PresentQueue(
    (present) => {
      this.started.push(present)
      const { promise, resolve } = Promise.withResolvers<void>()
      this.#running.push(resolve)
      return promise
    },
    ({ surfaceId }) => this.refreshed.push(surfaceId),
  )

  get running(): number {
    return this.#running.length
  }

  async settleOne(): Promise<void> {
    this.#running.shift()?.()
    await new Promise((resolve) => setImmediate(resolve))
  }

  async settleAll(): Promise<void> {
    while (this.#running.length > 0) await this.settleOne()
  }

  one(payload: SurfaceCommitPayload): SurfaceCommitPayload {
    this.queue.push(null, [payload])
    return payload
  }

  tree(revision: number, ...updates: SurfaceCommitPayload[]): void {
    this.queue.push({ group: 1, revision }, updates)
  }
}

let nextFrame = 1

/** A full frame whose pixels hold a number of their own, so equal frames are the same frame. */
function frame(surfaceId: number, patch: Partial<SurfaceCommitPayload> = {}): SurfaceCommitPayload {
  const pixels = new Uint32Array(64).fill(nextFrame++).buffer
  return makeShmCommit(8, 8, { surfaceId, pixels, ...patch })
}

function pixelsShown({ updates }: Present): (ArrayBuffer | null)[] {
  return updates.map(({ pixels }) => pixels)
}

/** A client that sends only damage, except right after it is asked for a full frame. */
function drawPartially(p: Presents, commits: number): void {
  let answered = 0
  for (let i = 0; i < commits; i++) {
    const asked = p.refreshed.length > answered
    answered = p.refreshed.length
    p.one(frame(ROOT, asked ? {} : PARTIAL))
  }
}

/** Follows what a surface shows: its last full frame and the partial ones drawn over it. */
class ShownSurfaces {
  readonly frames = new Map<number, (ArrayBuffer | null)[]>()
  readonly tickets: number[] = []

  apply({ surfaceId, unmapped, fullFrame, pixels, gpu }: SurfaceCommitPayload): void {
    if (gpu) this.tickets.push(gpu.ticket)
    if (unmapped) this.frames.delete(surfaceId)
    if (!pixels) return
    const base = fullFrame ? [] : (this.frames.get(surfaceId) ?? [])
    this.frames.set(surfaceId, base.concat(pixels))
  }
}

function random(seed: number): (below: number) => number {
  let state = seed
  return (below) => {
    state = (state * 48271) % 0x7fffffff
    return state % below
  }
}

let nextTicket = 1
const KINDS: readonly (() => Partial<SurfaceCommitPayload>)[] = [
  () => ({}),
  () => PARTIAL,
  () => PARTIAL,
  () => NO_DAMAGE,
  () => UNMAP,
  () => ({ ...NO_DAMAGE, gpu: gpuTicket(nextTicket++) }),
]

describe('PresentQueue', () => {
  test('presents a surface at once when nothing covers it', () => {
    const p = new Presents()
    p.one(frame(ROOT))
    p.one(frame(CHILD))
    expect(p.running).toBe(2)
  })

  test("keeps only a surface's newest full frame waiting behind a held revision", async () => {
    const p = new Presents()
    p.tree(1, frame(ROOT), frame(CHILD))
    p.one(frame(CHILD, { hasFrameCallbacks: true }))
    for (let i = 0; i < MANY; i++) p.one(frame(CHILD))
    const last = p.one(frame(CHILD, { logicalWidth: 4 }))
    expect(p.running).toBe(1)
    await p.settleAll()
    expect(p.started).toHaveLength(2)
    expect(p.started[1]!.tree).toBeNull()
    expect(p.started[1]!.updates).toEqual([{ ...last, hasFrameCallbacks: true }])
    expect(p.refreshed).toEqual([])
  })

  test('joins waiting trees into the newest revision, with every surface either covered', async () => {
    const p = new Presents()
    p.tree(1, frame(ROOT), frame(CHILD))
    const child = frame(CHILD)
    const other = frame(OTHER_CHILD)
    const root = frame(ROOT, { subsurfacesAbove: [] })
    p.tree(2, frame(ROOT), child)
    p.tree(3, root, other)
    const late = p.one(frame(CHILD))
    await p.settleAll()
    expect(p.started).toHaveLength(2)
    expect(p.started[1]!.tree).toEqual({ group: 1, revision: 3 })
    expect(p.started[1]!.updates[0]).toEqual(root)
    const shown = pixelsShown(p.started[1]!)
    expect(shown).toHaveLength(3)
    expect(shown).toContain(other.pixels)
    expect(shown).toContain(late.pixels)
  })

  test('a tree that joins a waiting subsurface still leads with its root', async () => {
    const p = new Presents()
    p.tree(1, frame(ROOT), frame(CHILD))
    p.one(frame(CHILD))
    p.tree(2, frame(ROOT), frame(CHILD))
    await p.settleAll()
    expect(p.started).toHaveLength(2)
    expect(p.started[1]!.updates.map(({ surfaceId }) => surfaceId)).toEqual([ROOT, CHILD])
  })

  test('presents every partial frame in order, and an unchanged commit keeps the frame under it', async () => {
    const p = new Presents()
    p.one(frame(ROOT))
    const first = p.one(frame(ROOT, PARTIAL))
    const second = p.one(frame(ROOT, PARTIAL))
    const moved = p.one(frame(ROOT, { ...NO_DAMAGE, inputRegion: [] }))
    await p.settleAll()
    expect(p.started.slice(1).map(({ updates }) => updates[0])).toEqual([
      first,
      { ...moved, pixels: second.pixels, packedRects: second.packedRects },
    ])
  })

  test('a client that only sends damage is asked for a full frame, which replaces the backlog', async () => {
    const p = new Presents()
    p.one(frame(ROOT))
    drawPartially(p, MANY)
    const full = p.one(frame(ROOT))
    await p.settleAll()
    expect(p.refreshed.length).toBeGreaterThan(0)
    expect(p.started).toHaveLength(2)
    expect(p.started[1]!.updates).toEqual([full])
  })

  test('holds a bounded number of partial frames', async () => {
    const p = new Presents()
    p.one(frame(ROOT))
    drawPartially(p, MANY)
    await p.settleAll()
    expect(p.started.length).toBeLessThan(20)
  })

  test('an unmap replaces the frames before it but not the ones after', async () => {
    const p = new Presents()
    p.one(frame(ROOT))
    for (let i = 0; i < MANY; i++) {
      p.one(frame(ROOT, PARTIAL))
      p.one(frame(ROOT, UNMAP))
      p.one(frame(ROOT))
    }
    await p.settleAll()
    expect(p.started.slice(1).map(({ updates }) => updates[0]!.unmapped)).toEqual([true, false])
  })

  test('never drops a WebGPU ticket', async () => {
    const p = new Presents()
    for (const ticket of [1, 2, 3]) p.one(frame(ROOT, { ...NO_DAMAGE, gpu: gpuTicket(ticket) }))
    p.one(frame(ROOT))
    await p.settleAll()
    expect(p.started.map(({ updates }) => updates[0]!.gpu?.ticket)).toEqual([1, 2, 3, undefined])
  })

  test('starts no two presents of one surface at once, whichever way they joined', async () => {
    const p = new Presents()
    p.one(frame(CHILD))
    p.tree(1, frame(ROOT), frame(CHILD))
    p.one(frame(OTHER_CHILD))
    // Joins the waiting tree, ahead of the running frame of its other subsurface.
    p.tree(2, frame(ROOT), frame(OTHER_CHILD))
    expect(p.running).toBe(2)
    await p.settleAll()
    expect(p.started).toHaveLength(3)
    expect(p.started[2]!.updates).toHaveLength(3)
  })

  test('shows what presenting every commit in order would, however they joined', async () => {
    for (let seed = 1; seed <= 300; seed++) {
      const next = random(seed)
      const p = new Presents()
      const expected = new ShownSurfaces()
      const make = (surfaceId: number) => {
        const payload = frame(surfaceId, KINDS[next(KINDS.length)]!())
        expected.apply(payload)
        return payload
      }
      for (let revision = 1; revision <= 40; revision++) {
        const children = [CHILD, OTHER_CHILD].filter(() => next(2) === 0)
        if (children.length > 0) p.tree(revision, ...[ROOT].concat(children).map(make))
        p.one(make([ROOT, CHILD, OTHER_CHILD][next(3)]!))
        if (next(4) === 0) await p.settleOne()
      }
      await p.settleAll()
      const shown = new ShownSurfaces()
      for (const { updates } of p.started) updates.forEach((update) => shown.apply(update))
      expect(shown.frames).toEqual(expected.frames)
      expect(shown.tickets.toSorted((a, b) => a - b)).toEqual(expected.tickets)
    }
  })
})
