/** Names a surface on the page. The client may use the same `wl_surface` again for something new. */
export function surfaceKey(connectionGen: number, surfaceId: number, incarnation: number): string {
  return `${connectionGen}:${surfaceId}:${incarnation}`
}

/**
 * Runs work in the order it was queued for each key. Work that shares no key runs at the same
 * time, and work that fails does not hold up what follows it.
 */
export class SurfaceTurns {
  readonly #last = new Map<string, Promise<void>>()

  run(keys: readonly string[], work: () => Promise<void>): void {
    const earlier = keys.flatMap((key) => this.#last.get(key) ?? [])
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
