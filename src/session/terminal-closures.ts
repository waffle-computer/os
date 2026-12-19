import type { BootedSystem } from '@waffle-os/runtime'
import { errno } from './disk'
import { WasiErrno, type TerminalGeometry } from './terminal-io'

// Init gives the shell 500 ms to exit before SIGKILL. Allow time for the exit report too.
const TERMINAL_EXIT_LIMIT_MS = 1_000

interface ClosingTerminal {
  readonly timer: ReturnType<typeof setTimeout>
  exited: boolean
  drained: boolean
}

/**
 * The slot needs both ends back. The shell can exit while the page still drains its output,
 * or the page can finish first. Only the kernel can tell which waiting open gets the slot.
 */
export class TerminalClosures {
  readonly #pending = new Map<string, ClosingTerminal>()
  #next?: PromiseWithResolvers<void>

  start(key: string): void {
    if (this.#pending.has(key)) return
    this.#next ??= Promise.withResolvers<void>()
    this.#pending.set(key, {
      timer: setTimeout(() => this.#finish(key), TERMINAL_EXIT_LIMIT_MS),
      exited: false,
      drained: false,
    })
  }

  exited(key: string): void {
    const close = this.#pending.get(key)
    if (!close) return
    close.exited = true
    if (close.drained) this.#finish(key)
  }

  drained(key: string): void {
    const close = this.#pending.get(key)
    if (!close) return
    close.drained = true
    if (close.exited) this.#finish(key)
  }

  #finish(key: string): void {
    const close = this.#pending.get(key)
    if (!close) return
    clearTimeout(close.timer)
    this.#pending.delete(key)
    this.#next?.resolve()
    this.#next = this.#pending.size ? Promise.withResolvers<void>() : undefined
  }

  clear(): void {
    for (const close of this.#pending.values()) clearTimeout(close.timer)
    this.#pending.clear()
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
