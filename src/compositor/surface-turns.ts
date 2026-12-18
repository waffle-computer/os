/** Names a surface on the page. The client may use the same `wl_surface` again for something new. */
export function surfaceKey(connectionGen: number, surfaceId: number, incarnation: number): string {
  return `${connectionPrefix(connectionGen)}${surfaceId}:${incarnation}`
}

/** What every key of a client begins with. */
export function connectionPrefix(connectionGen: number): string {
  return `${connectionGen}:`
}

/**
 * Runs work in the order it was queued for each key. Work that shares no key runs at the same
 * time, and work that fails does not hold up what follows it.
 */
export class SurfaceTurns {
  readonly #last = new Map<string, Promise<void>>()

  run(keys: readonly string[], work: () => Promise<void>): void {
    const earlier = keys.flatMap((key) => this.#last.get(key) ?? [])
    this.#queue(keys, earlier, work)
  }

  /**
   * Runs the last work of a surface, after everything its client has queued: the commits of other
   * surfaces may still name this one. They do not wait for it in turn.
   */
  runLast(connectionGen: number, key: string, work: () => Promise<void>): void {
    const prefix = connectionPrefix(connectionGen)
    const earlier = Array.from(this.#last).flatMap(([other, turn]) =>
      other.startsWith(prefix) ? turn : [],
    )
    this.#queue([key], earlier, work)
  }

  #queue(
    keys: readonly string[],
    earlier: readonly Promise<void>[],
    work: () => Promise<void>,
  ): void {
    const turn: Promise<void> = Promise.all(earlier)
      .then(work)
      .catch(() => {})
      .then(() => this.#finish(keys, turn))
    for (const key of keys) this.#last.set(key, turn)
  }

  #finish(keys: readonly string[], turn: Promise<void>): void {
    for (const key of keys) {
      if (this.#last.get(key) === turn) this.#last.delete(key)
    }
  }
}
