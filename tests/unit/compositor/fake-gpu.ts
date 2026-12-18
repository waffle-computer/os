import type {
  DisplayHostGpuBinding,
  DisplayHostGpuClient,
  DisplayHostSurface,
} from '../../../src/session/wayland'
import type { FakeDisplay } from './fake-display'

interface CommittedFrame {
  readonly binding: number
  readonly surface: number
  readonly ticket: number
  /** It is on screen, which the page has yet to hear. */
  shown: boolean
  readonly resolve: () => void
  readonly reject: (error: Error) => void
}

/**
 * The WebGPU of one client, as the runtime has it (`gpu-bindings.ts` and `frame-slot.ts` in
 * `@waffle-os/runtime`): a commit is answered once its frame is on screen, and fails if its
 * binding ends before that. The old picture stays on the canvas either way.
 */
export class FakeGpuClient implements DisplayHostGpuClient {
  readonly generation = 1
  readonly pid: number
  /** Keep committed frames off the screen until `show`, or `drop`, or the end of their binding. */
  hold = false
  /** Every ticket whose frame has been on screen. */
  readonly shown = new Set<number>()
  readonly #display: FakeDisplay
  readonly #access = new AbortController()
  /** What the client has drawn, by ticket. */
  readonly #sizes = new Map<number, number>()
  readonly #frames = new Set<CommittedFrame>()
  #nextBinding = 1

  constructor(display: FakeDisplay, pid: number) {
    this.#display = display
    this.pid = pid
  }

  get signal(): AbortSignal {
    return this.#access.signal
  }

  /** Commits that the page still waits for. */
  get inFlight(): number {
    return this.#frames.size
  }

  /** The client draws a square frame that it will commit with this ticket. */
  draw(ticket: number, size: number): void {
    this.#sizes.set(ticket, size)
  }

  async bind(
    surface: DisplayHostSurface,
    resizeGeneration: number,
  ): Promise<DisplayHostGpuBinding> {
    if (this.signal.aborted) throw new Error('GPU binding unavailable')
    const id = this.#nextBinding++
    return {
      id,
      resizeGeneration,
      commit: (ticket) => this.#commit(id, surface.id, ticket),
      abandon: async () => {},
      dispose: async () => this.#end((frame) => frame.binding === id),
    }
  }

  /** Puts all that is committed on screen. The page hears of it with `show`, at the latest. */
  publish(): void {
    for (const frame of this.#frames) this.#publish(frame)
  }

  /** Shows all that is committed, and tells the page. */
  show(): void {
    this.publish()
    this.#end(() => true)
  }

  /** Loses all that is committed and not on screen yet. */
  drop(): void {
    this.#end(() => true)
  }

  /** The client may use no WebGPU any more. */
  revokeAccess(): void {
    this.drop()
    this.#access.abort()
  }

  #commit(binding: number, surface: number, ticket: number): Promise<void> {
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    const frame = { binding, surface, ticket, shown: false, resolve, reject }
    this.#frames.add(frame)
    if (this.hold) return promise
    this.#publish(frame)
    this.#end((other) => other === frame)
    return promise
  }

  #publish(frame: CommittedFrame): void {
    const size = this.#sizes.get(frame.ticket)
    if (size === undefined) throw new Error(`nothing drawn for ticket ${frame.ticket}`)
    if (frame.shown || !this.#display.canvases.has(frame.surface)) return
    frame.shown = true
    this.shown.add(frame.ticket)
    this.#display.showGpu(frame.surface, size)
  }

  #end(matches: (frame: CommittedFrame) => boolean): void {
    for (const frame of Array.from(this.#frames).filter(matches)) {
      this.#frames.delete(frame)
      if (frame.shown) frame.resolve()
      else frame.reject(new Error('GPU binding or frame unavailable'))
    }
  }
}
