import type { BootedSystem } from '@waffle-os/runtime'
import { errno } from './disk'
import { WasiErrno, type TerminalGeometry } from './terminal-io'

// Init gives the shell 500 ms to exit before SIGKILL. Allow time for the exit report too.
const TERMINAL_EXIT_LIMIT_MS = 1_000

/**
 * Closing the master leaves the slot occupied until the shell drops the slave. Each exit wakes
 * everyone waiting for room. Only the kernel can tell which of them gets the slot.
 */
export class TerminalClosures {
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>()
  #next?: PromiseWithResolvers<void>

  start(key: string): void {
    this.#next ??= Promise.withResolvers<void>()
    this.#timers.set(
      key,
      setTimeout(() => this.finish(key), TERMINAL_EXIT_LIMIT_MS),
    )
  }

  finish(key: string): void {
    const timer = this.#timers.get(key)
    if (timer === undefined) return
    clearTimeout(timer)
    this.#timers.delete(key)
    this.#next?.resolve()
    this.#next = this.#timers.size ? Promise.withResolvers<void>() : undefined
  }

  clear(): void {
    for (const timer of this.#timers.values()) clearTimeout(timer)
    this.#timers.clear()
    this.#next?.resolve()
    this.#next = undefined
  }

  async open(
    boot: BootedSystem,
    geometry: TerminalGeometry,
    canOpen: () => boolean,
    cancelled?: () => boolean,
  ) {
    while (canOpen()) {
      // An exit can arrive between the kernel refusing the request and ready rejecting.
      const closing = this.#next?.promise
      const tty = boot.openTerminal(geometry)
      try {
        return { tty, ready: await tty.ready }
      } catch (error) {
        tty.close()
        if (!canOpen() || cancelled?.()) return null
        const next = closing ?? this.#next?.promise
        if (errno(error) !== WasiErrno.ENOSPC || !next) throw error
        await next
        if (cancelled?.()) return null
      }
    }
    return null
  }
}
