import type { FetchFile } from './load'
import { readPayloadArchive } from './archive'
import { Mode, type FileRecord, type Image, type PayloadDescriptor, type Unit } from './catalog'
import { digest } from './disk'
import { withPageTurns } from './page-turn'
import { describe } from './state'

export const SLOTS = 4
const MEMBERS_PER_TURN = 256
const HTTP_SERVER_ERROR = 500
export interface RetryPolicy {
  attempts: number
  stallMs: number
  backoffMs: number
}
// One stall window outlasts the few seconds a browser test holds a request before it resets,
// and every attempt plus backoff still fits inside the 60 s boot wait.
const RETRY: RetryPolicy = { attempts: 3, stallMs: 15_000, backoffMs: 1_000 }
// A blocked thread runs its late timers before it reads bytes that arrived meanwhile. Counting
// checks instead of time makes a block of any length one quiet check, not a stall.
const STALL_CHECKS = 15
export interface HydratedPayload {
  readonly key: string
  readonly sha256: string
  readonly files: readonly FileRecord[]
  readonly members?: ReadonlyMap<string, Uint8Array>
}
export interface Payload {
  readonly unit: Unit
  readonly bytes: Uint8Array
  readonly payloads?: readonly HydratedPayload[]
}
export type PayloadLoader = (
  descriptor: PayloadDescriptor,
  signal: AbortSignal,
) => Promise<HydratedPayload | undefined>

/** A file of the system did not arrive. The message names it where the browser does not hide it. */
export class DownloadError extends Error {}

// The origin answered and the answer is wrong: asking again returns the same bytes.
class Permanent extends DownloadError {}

function failed(response: Response, url: string | URL) {
  const message = 'Download failed (' + response.status + '): ' + url
  if (response.status >= HTTP_SERVER_ERROR) return new Error(message)
  return new Permanent(message)
}

async function body(
  stream: ReadableStream<Uint8Array>,
  url: string | URL,
  length: number,
  signal: AbortSignal,
  progress: () => void,
) {
  const reader = stream.getReader()
  const bytes = new Uint8Array(length)
  let offset = 0
  for (;;) {
    const part = await reader.read()
    signal.throwIfAborted()
    if (part.done) break
    if (part.value.length > length - offset) throw new Permanent('Download length mismatch: ' + url)
    bytes.set(part.value, offset)
    offset += part.value.length
    progress()
  }
  if (offset !== length) throw new Permanent('Download length mismatch: ' + url)
  return bytes
}

const plainFetch: FetchFile = async (url, init, read) => read(await fetch(url, init))

async function attempt(
  url: string | URL,
  length: number,
  stop: AbortSignal,
  stallMs: number,
  request: FetchFile,
) {
  const abort = new AbortController()
  const signal = AbortSignal.any([stop, abort.signal])
  let quiet = 0
  const timer = setInterval(() => {
    quiet++
    if (quiet > STALL_CHECKS) abort.abort(new Error('Download stalled: ' + url))
  }, stallMs / STALL_CHECKS)
  try {
    signal.throwIfAborted()
    return await request(url, { signal }, async (response) => {
      if (!response.ok || !response.body) throw failed(response, url)
      return body(response.body, url, length, signal, () => (quiet = 0))
    })
  } finally {
    clearInterval(timer)
    abort.abort()
  }
}

async function pause(ms: number, signal: AbortSignal) {
  signal.throwIfAborted()
  const { promise, resolve } = Promise.withResolvers<void>()
  const wake = () => resolve()
  const timer = setTimeout(wake, ms)
  signal.addEventListener('abort', wake, { once: true })
  try {
    await promise
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', wake)
  }
  signal.throwIfAborted()
}

export async function download(
  url: string | URL,
  length: number,
  stop: AbortSignal,
  { policy = RETRY, request = plainFetch }: { policy?: RetryPolicy; request?: FetchFile } = {},
) {
  for (let tries = 1; ; tries++) {
    try {
      return await attempt(url, length, stop, policy.stallMs, request)
    } catch (error) {
      if (stop.aborted || error instanceof Permanent) throw error
      if (tries >= policy.attempts) throw new DownloadError(describe(error), { cause: error })
    }
    await pause(policy.backoffMs * 2 ** (tries - 1), stop)
  }
}

export async function fetchPayload(
  descriptor: PayloadDescriptor,
  signal: AbortSignal,
): Promise<HydratedPayload> {
  const archive = await download(descriptor.url, descriptor.compressedBytes, signal)
  const members = await readPayloadArchive(archive, descriptor, signal)
  return withPageTurns(signal, async (nextTurn) => {
    const files: FileRecord[] = []
    for (const [path, bytes] of members) {
      if (files.length && files.length % MEMBERS_PER_TURN === 0) await nextTurn()
      signal.throwIfAborted()
      files.push({
        path,
        mode: Mode.Data,
        bytes: bytes.length,
        sha256: await digest(bytes),
        payload: descriptor.key,
      })
    }
    signal.throwIfAborted()
    return { key: descriptor.key, sha256: descriptor.sha256, members, files }
  })
}

export async function fetchUnit(
  image: Image,
  unit: Unit,
  signal: AbortSignal,
  missingPayloadKeys: readonly string[] = [],
  existing?: Uint8Array,
  loadPayload: PayloadLoader = fetchPayload,
): Promise<Payload> {
  const { path, bytes, sha256 } = unit.file
  const data = existing ?? (await download(image.urls[unit.name]!, bytes, signal))
  if ((await digest(data)) !== sha256) throw new Permanent('Digest mismatch: ' + path)
  if (!missingPayloadKeys.length) return { unit, bytes: data }
  const payloads: HydratedPayload[] = []
  for (const key of missingPayloadKeys) {
    const descriptor = image.payloads[key]
    if (!descriptor) throw new Error('Unknown payload: ' + key)
    const hydrated = await loadPayload(descriptor, signal)
    if (hydrated) payloads.push(hydrated)
  }
  return payloads.length ? { unit, bytes: data, payloads } : { unit, bytes: data }
}
