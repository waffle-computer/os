/** A consumer accepts one immutable chunk at a time. Awaiting it bounds the next read. */
export type WriteChunk = (chunk: Uint8Array<ArrayBuffer>) => Promise<void>
export type ProduceFile = (write: WriteChunk, signal: AbortSignal) => Promise<void>

/** Retiring a Home root must never wait for a host disk or a browser prompt. */
export function interruptible(write: WriteChunk, signal: AbortSignal): WriteChunk {
  return async (chunk) => {
    signal.throwIfAborted()
    const { promise, reject } = Promise.withResolvers<never>()
    const cancel = () => reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
    try {
      await Promise.race([Promise.try(write, chunk), promise])
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }
}
