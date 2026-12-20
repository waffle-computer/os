import type { State } from './state'

/**
 * Delivers published states to the session's listener once the code that published them yields.
 * A listener never runs inside a session operation, so it cannot re-enter one half done; the
 * session's `state` is already current when it runs. A run of states in one phase coalesces to
 * the latest, and every change of phase is delivered, in order.
 */
export class Announcer {
  private readonly queued: State[] = []

  constructor(private readonly deliver: (state: State) => void) {}

  announce(state: State): void {
    const last = this.queued.length - 1
    if (last >= 0 && this.queued[last]!.phase === state.phase) {
      this.queued[last] = state
      return
    }
    this.queued.push(state)
    if (last < 0) queueMicrotask(() => this.flush())
  }

  private flush(): void {
    for (const state of this.queued.splice(0)) this.deliver(state)
  }
}

export function notifySafely(fn: (() => void) | undefined): void {
  if (!fn) return
  try {
    fn()
  } catch {
    // Isolate UI reporter failures so terminal retirement and later saves always complete.
  }
}
