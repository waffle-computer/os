import type {
  SharedTerminal,
  TerminalCheckpoint,
  TerminalCheckpointProvider,
  TerminalPosition,
} from '@waffle-os/runtime/workspaces'
import type { ShellStartup } from '../shell-startup'
import {
  CAPTURE_DEFERRED,
  INITIAL_GRID,
  validDimension,
  type ByteOutput,
  type LocalDisplay,
  type TerminalGeometry,
} from '../terminal-display'

type Local = SharedTerminal['local']
type Request = Parameters<TerminalCheckpointProvider['capture']>[0]
type Output = ByteOutput | LocalDisplay

interface Capture {
  readonly answer: PromiseWithResolvers<TerminalCheckpoint | undefined>
  readonly maxBytes: number
  readonly signal: AbortSignal
  deferredAt?: number
}

/**
 * One local reader. Its next read can sleep indefinitely while an effective size or a
 * checkpoint wakes the parser. Only the parser advances the acknowledged position.
 */
export class LocalTerminalOutput {
  private position: TerminalPosition = { ...INITIAL_GRID, generation: 0, at: 0 }
  private readonly sizes: TerminalPosition[] = []
  private output?: Output
  private display?: LocalDisplay
  private request?: Capture
  private wake?: () => void
  private reading = false
  private bytes?: Uint8Array
  private done = false
  private failure?: { error: unknown }

  capture({ signal, maxBytes }: Request): Promise<TerminalCheckpoint | undefined> | undefined {
    if (!this.display || this.request || signal.aborted) return
    const answer = Promise.withResolvers<TerminalCheckpoint | undefined>()
    const request = { signal, maxBytes, answer }
    this.request = request
    const cancel = () => this.finish(request)
    signal.addEventListener('abort', cancel, { once: true })
    this.wake?.()
    return answer.promise.finally(() => signal.removeEventListener('abort', cancel))
  }

  private finish(request: Capture, result?: TerminalCheckpoint): void {
    if (this.request !== request) return
    this.request = undefined
    request.answer.resolve(result)
  }

  /** A replacement cannot vouch for any part of the original parser's prefix. */
  replace(output: Output | undefined): void {
    if (output === this.output) return
    this.disableCapture()
    this.output = output
  }

  disableCapture(): void {
    this.display = undefined
    if (this.request) this.finish(this.request)
  }

  private snapshot(request: Capture): void {
    const { display, position } = this
    if (!display || request.signal.aborted) return this.finish(request)
    try {
      const state = display.serialize(position)
      if (this.request !== request || request.signal.aborted) return
      if (state === CAPTURE_DEFERRED) {
        request.deferredAt = position.at
        return
      }
      if (!state?.byteLength || state.byteLength > request.maxBytes) return this.finish(request)
      this.finish(request, { ...position, state })
    } catch (error) {
      if (this.request !== request) return
      this.request = undefined
      request.answer.reject(error)
    }
  }

  async read(
    tty: Local,
    output: Output | undefined,
    geometry: TerminalGeometry,
    startup: ShellStartup,
    failed: (error: unknown) => void,
  ): Promise<void> {
    this.output = output
    if (output && 'applySize' in output) this.display = output
    tty.onSize = (position) => {
      this.sizes.push(position)
      this.wake?.()
    }
    try {
      tty.resize(geometry.cols, geometry.rows)
      const reader = tty.output.getReader()
      // The first size can be waiting for init to report on this very PTY.
      // A broken stream must release that wait even while the display is busy.
      const fail = (error: unknown) => {
        if (this.failure) return
        this.failure = { error }
        this.wake?.()
        failed(error)
      }
      void reader.closed.catch(fail)
      await this.drain(reader, startup, fail)
    } finally {
      tty.onSize = undefined
      this.disableCapture()
      this.done = true
      this.output = undefined
      this.bytes = undefined
      this.sizes.length = 0
    }
  }

  private async drain(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    startup: ShellStartup,
    fail: (error: unknown) => void,
  ): Promise<void> {
    for (;;) {
      if (this.failure) throw this.failure.error
      if (!this.reading && !this.bytes && !this.done) this.pull(reader, fail)
      const size = this.sizes[0]
      if (size && !Number.isSafeInteger(size.at)) throw new Error('Invalid size offset.')
      if (size && size.at <= this.position.at) {
        await this.resize(size)
        continue
      }
      if (this.request && this.request.deferredAt !== this.position.at) {
        this.snapshot(this.request)
        continue
      }
      if (this.bytes) {
        await this.write(this.bytes, startup)
        continue
      }
      if (this.done) return
      const idle = Promise.withResolvers<void>()
      this.wake = idle.resolve
      await idle.promise
    }
  }

  private pull(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    fail: (error: unknown) => void,
  ): void {
    this.reading = true
    void reader.read().then((chunk) => {
      if (this.done) return
      this.reading = false
      if (chunk.done) this.done = true
      else if (chunk.value.byteLength) this.bytes = chunk.value
      this.wake?.()
    }, fail)
  }

  private async resize(size: TerminalPosition): Promise<void> {
    const { position, output } = this
    if (
      size.at !== position.at ||
      size.generation !== position.generation + 1 ||
      !validDimension(size.cols) ||
      !validDimension(size.rows)
    )
      throw new Error('Invalid local terminal size position.')
    this.sizes.shift()
    const changed = size.cols !== position.cols || size.rows !== position.rows
    if (changed && output && 'applySize' in output) await output.applySize(size)
    this.position = size
  }

  private async write(bytes: Uint8Array, startup: ShellStartup): Promise<void> {
    const { position, output } = this
    const next = this.sizes[0]
    const count = next ? Math.min(next.at - position.at, bytes.length) : bytes.length
    const part = count === bytes.length ? bytes : bytes.subarray(0, count)
    this.bytes = count === bytes.length ? undefined : bytes.subarray(count)
    const written = output?.write(part)
    if (written) await written
    this.position = { ...position, at: position.at + count }
    startup.observe(part)
  }
}
