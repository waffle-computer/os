/** A consumer accepts one immutable chunk at a time. Awaiting it bounds the next read. */
export type WriteChunk = (chunk: Uint8Array<ArrayBuffer>) => Promise<void>
export type ProduceFile = (write: WriteChunk, signal: AbortSignal) => Promise<void>
