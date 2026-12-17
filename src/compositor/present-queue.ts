import { surfaceKey } from './gpu-host'
import type { SurfaceCommitPayload } from './worker-protocol'

/** The display revision that shows a surface tree's commits at once. */
export interface TreeRevision {
  readonly group: number
  readonly revision: number
}

/** One surface's commit, or a whole tree's in one revision with the tree's root first. */
export interface Present {
  readonly tree: TreeRevision | null
  readonly updates: readonly SurfaceCommitPayload[]
}

interface QueuedPresent extends Present {
  readonly keys: readonly string[]
  running: boolean
}

/**
 * Partial frames that may wait for a surface before its next one is asked for in full. High
 * enough that a client a few frames ahead of the display keeps uploading only its damage.
 */
const MAX_WAITING_PARTIAL_FRAMES = 8

export function payloadKey(payload: SurfaceCommitPayload): string {
  return surfaceKey(payload.connectionGen, payload.surfaceId, payload.surfaceIncarnation)
}

/**
 * One commit that leaves its surface as `older` and then `newer` would, or null if each needs its
 * own turn: a partial frame needs the pixels under it, a WebGPU ticket has to be published, and an
 * unmap drops what the surface held.
 */
function combine(
  older: SurfaceCommitPayload,
  newer: SurfaceCommitPayload,
): SurfaceCommitPayload | null {
  if (older.gpu || newer.gpu) return null
  if (older.unmapped && !newer.unmapped) return null
  const hasFrameCallbacks = older.hasFrameCallbacks || newer.hasFrameCallbacks
  if (newer.unmapped || newer.fullFrame || !older.pixels) return { ...newer, hasFrameCallbacks }
  if (newer.pixels) return null
  const { pixels, packedRects, fullFrame } = older
  return { ...newer, hasFrameCallbacks, pixels, packedRects, fullFrame }
}

/** Both presents as one, shown at the same time, or null if `newer` has to come later. */
function merge(older: QueuedPresent, newer: QueuedPresent): QueuedPresent | null {
  if (older.tree && newer.tree && older.tree.group !== newer.tree.group) return null
  const updates = new Map(older.keys.map((key, index) => [key, older.updates[index]!]))
  for (const [index, key] of newer.keys.entries()) {
    const update = newer.updates[index]!
    const before = updates.get(key)
    const combined = before ? combine(before, update) : update
    if (!combined) return null
    updates.set(key, combined)
  }
  const root = newer.tree || !older.tree ? newer.keys[0]! : older.keys[0]!
  const keys = [root].concat(Array.from(updates.keys()).filter((key) => key !== root))
  return {
    tree: newer.tree ?? older.tree,
    keys,
    updates: keys.map((key) => updates.get(key)!),
    running: false,
  }
}

function overlap(a: QueuedPresent, b: QueuedPresent): boolean {
  return a.keys.some((key) => b.keys.includes(key))
}

/**
 * Presents each surface's commits one at a time, in the order they came. A tree takes its turn on
 * every surface it covers, not only the root: otherwise a subsurface's own unmap could cancel the
 * revision in flight and lose the parent's frame.
 *
 * A commit joins the one waiting before it where that leaves the same result. The display shows
 * no revision while the tab is hidden, so a client that draws without waiting for frame callbacks
 * would otherwise queue its pixels without limit.
 */
export class PresentQueue {
  readonly #present: (present: Present) => Promise<void>
  readonly #requestFullFrame: (payload: SurfaceCommitPayload) => void
  /** Running and waiting presents, oldest first. */
  readonly #queue: QueuedPresent[] = []

  /** `present` settles once the display has answered, and never rejects. */
  constructor(
    present: (present: Present) => Promise<void>,
    requestFullFrame: (payload: SurfaceCommitPayload) => void,
  ) {
    this.#present = present
    this.#requestFullFrame = requestFullFrame
  }

  push(tree: TreeRevision | null, updates: readonly SurfaceCommitPayload[]): void {
    const entry = { tree, updates, keys: updates.map(payloadKey), running: false }
    if (this.#joinWaiting(entry)) return
    this.#queue.push(entry)
    if (!this.#blocked(entry)) {
      void this.#run(entry)
      return
    }
    for (const [index, key] of entry.keys.entries()) {
      if (this.#waitingFrames(key) > MAX_WAITING_PARTIAL_FRAMES)
        this.#requestFullFrame(entry.updates[index]!)
    }
  }

  clear(): void {
    this.#queue.length = 0
  }

  /** Merges `entry` into the waiting presents before it, as far back as it reaches. */
  #joinWaiting(entry: QueuedPresent): boolean {
    let at = this.#queue.length
    let joined = entry
    for (;;) {
      const before = this.#lastWaiting(joined, at)
      const merged = before < 0 ? null : merge(this.#queue[before]!, joined)
      if (!merged) return joined !== entry
      if (joined !== entry) this.#queue.splice(at, 1)
      this.#queue[before] = merged
      joined = merged
      at = before
    }
  }

  #lastWaiting(entry: QueuedPresent, end: number): number {
    for (let index = end - 1; index >= 0; index--) {
      const other = this.#queue[index]!
      if (!other.running && overlap(other, entry)) return index
    }
    return -1
  }

  #waitingFrames(key: string): number {
    const holds = ({ running, keys, updates }: QueuedPresent) =>
      !running && Boolean(updates[keys.indexOf(key)]?.pixels)
    return this.#queue.filter(holds).length
  }

  #blocked(entry: QueuedPresent): boolean {
    const at = this.#queue.indexOf(entry)
    return this.#queue.some(
      (other, index) => other !== entry && (other.running || index < at) && overlap(other, entry),
    )
  }

  async #run(entry: QueuedPresent): Promise<void> {
    entry.running = true
    await this.#present(entry)
    const at = this.#queue.indexOf(entry)
    if (at < 0) return
    this.#queue.splice(at, 1)
    for (const next of this.#queue.slice()) {
      if (!next.running && !this.#blocked(next)) void this.#run(next)
    }
  }
}
