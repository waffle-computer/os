import type { LocalListenerClient } from '../local-port'

const MAX_CLIPBOARD_BYTES = 1024 * 1024
const PIPE_CHUNK_BYTES = 65_536
const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder('utf-8', { fatal: false })

interface ActivePipeOp {
  cancelled: boolean
  requestId: number
}

export class SelectionPipeBridge {
  readonly #active = new Set<ActivePipeOp>()
  #hostClipboardBytes: Uint8Array = new Uint8Array(0)
  #hostClipboardMimes: readonly string[] = []

  get hostMimeTypes(): readonly string[] {
    return this.#hostClipboardMimes
  }

  setHostClipboardText(text: string | null): readonly string[] {
    if (text === null) {
      this.#hostClipboardBytes = new Uint8Array(0)
      this.#hostClipboardMimes = []
      return this.#hostClipboardMimes
    }
    const encoded = utf8Encoder.encode(text)
    this.#hostClipboardBytes =
      encoded.byteLength > MAX_CLIPBOARD_BYTES ? encoded.subarray(0, MAX_CLIPBOARD_BYTES) : encoded
    this.#hostClipboardMimes = ['text/plain;charset=utf-8', 'text/plain', 'UTF8_STRING']
    return this.#hostClipboardMimes
  }

  cancelAll(listener: LocalListenerClient | null): void {
    for (const op of this.#active) {
      op.cancelled = true
      if (listener && op.requestId > 0) {
        void listener.cancelPipe(op.requestId).catch(() => {})
      }
    }
    this.#active.clear()
  }

  async writeHostClipboardToPipe(
    listener: LocalListenerClient,
    transferId: string,
    closeTransfer: () => void,
  ): Promise<void> {
    const bytes = this.#hostClipboardBytes
    const op: ActivePipeOp = { cancelled: false, requestId: 0 }
    this.#active.add(op)
    try {
      let offset = 0
      while (!op.cancelled && offset < bytes.byteLength) {
        const end = Math.min(offset + PIPE_CHUNK_BYTES, bytes.byteLength)
        const chunk = bytes.subarray(offset, end)
        const tracked = listener.startWritePipe(transferId, chunk)
        op.requestId = tracked.requestId
        const reply = await tracked.promise
        op.requestId = 0
        if (op.cancelled || reply.errno !== 0 || !reply.count || reply.count <= 0) {
          break
        }
        offset += reply.count
      }
    } catch {
      // Pipe broken, cancelled, or listener closed.
    } finally {
      this.#active.delete(op)
      closeTransfer()
    }
  }

  async readSelectionFromPipe(
    listener: LocalListenerClient,
    sendWriteEnd: (writeTransferId: string) => void,
  ): Promise<
    { readonly ok: true; readonly text: string } | { readonly ok: false; readonly error: string }
  > {
    const op: ActivePipeOp = { cancelled: false, requestId: 0 }
    this.#active.add(op)
    let read: string | undefined
    const chunks: Uint8Array[] = []
    let totalBytes = 0
    try {
      const pipe = await listener.createPipe()
      read = pipe.read
      if (op.cancelled) {
        void listener.releaseTransfer(pipe.write).catch(() => {})
        return { ok: false, error: 'Selection transfer cancelled' }
      }
      sendWriteEnd(pipe.write)
      while (!op.cancelled) {
        const remaining = MAX_CLIPBOARD_BYTES - totalBytes
        const readSize = remaining > 0 ? Math.min(PIPE_CHUNK_BYTES, remaining) : 1
        const tracked = listener.startReadPipe(pipe.read, readSize)
        op.requestId = tracked.requestId
        const reply = await tracked.promise
        op.requestId = 0
        if (op.cancelled) {
          return { ok: false, error: 'Selection transfer cancelled' }
        }
        if (reply.errno !== 0) {
          return { ok: false, error: `Selection pipe read failed (errno ${reply.errno})` }
        }
        if (!reply.data || reply.data.byteLength === 0) break
        if (remaining <= 0) {
          return { ok: false, error: 'Selection exceeds 1 MiB clipboard limit' }
        }
        chunks.push(reply.data)
        totalBytes += reply.data.byteLength
      }
      if (op.cancelled) {
        return { ok: false, error: 'Selection transfer cancelled' }
      }
      const joined = new Uint8Array(totalBytes)
      let offset = 0
      for (const chunk of chunks) {
        joined.set(chunk, offset)
        offset += chunk.byteLength
      }
      return { ok: true, text: utf8Decoder.decode(joined) }
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }
    } finally {
      this.#active.delete(op)
      if (read !== undefined) void listener.releaseTransfer(read).catch(() => {})
    }
  }
}
