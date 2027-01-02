/** A consumer accepts one immutable chunk at a time. Awaiting it bounds the next read. */
export type WriteChunk = (chunk: Uint8Array<ArrayBuffer>) => Promise<void>
export type ProduceFile = (write: WriteChunk, signal: AbortSignal) => Promise<void>

// A browser prompt or write can outlive the guest that requested it.
export async function untilAbort<T>(signal: AbortSignal, start: () => Promise<T>) {
  signal.throwIfAborted()
  const cancelled = Promise.withResolvers<never>()
  const cancel = () => cancelled.reject(signal.reason)
  signal.addEventListener('abort', cancel, { once: true })
  try {
    return await Promise.race([Promise.try(start), cancelled.promise])
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}
