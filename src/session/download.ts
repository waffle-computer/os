import { readPythonStdlib } from './archive'
import { Mode, PYTHON, type Image, type Unit, type FileRecord } from './catalog'
import { digest } from './disk'

export const SLOTS = 4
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
export interface Payload {
  unit: Unit
  bytes?: Uint8Array
  library?: FileRecord[]
  members?: ReadonlyMap<string, Uint8Array>
}

// The origin answered and the answer is wrong: asking again returns the same bytes.
class Permanent extends Error {}

function failed(response: Response, url: string | URL) {
  const message = 'Download failed (' + response.status + '): ' + url
  if (response.status >= HTTP_SERVER_ERROR) return new Error(message)
  return new Permanent(message)
}

async function attempt(url: string | URL, length: number, stop: AbortSignal, stallMs: number) {
  const abort = new AbortController()
  const signal = AbortSignal.any([stop, abort.signal])
  let quiet = 0
  const timer = setInterval(() => {
    quiet++
    if (quiet > STALL_CHECKS) abort.abort(new Error('Download stalled: ' + url))
  }, stallMs / STALL_CHECKS)
  try {
    signal.throwIfAborted()
    const response = await fetch(url, { signal })
    if (!response.ok || !response.body) throw failed(response, url)
    const reader = response.body.getReader()
    const bytes = new Uint8Array(length)
    let offset = 0
    for (;;) {
      const part = await reader.read()
      signal.throwIfAborted()
      if (part.done) break
      if (part.value.length > length - offset)
        throw new Permanent('Download length mismatch: ' + url)
      bytes.set(part.value, offset)
      offset += part.value.length
      quiet = 0
    }
    if (offset !== length) throw new Permanent('Download length mismatch: ' + url)
    return bytes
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
  policy = RETRY,
) {
  for (let tries = 1; ; tries++) {
    try {
      return await attempt(url, length, stop, policy.stallMs)
    } catch (error) {
      if (stop.aborted || error instanceof Permanent || tries >= policy.attempts) throw error
    }
    await pause(policy.backoffMs * 2 ** (tries - 1), stop)
  }
}

async function library(image: Image, signal: AbortSignal) {
  const archive = await download(image.archiveUrl, image.archive.compressedBytes, signal)
  const members = await readPythonStdlib(archive, image.archive, signal)
  const library: FileRecord[] = []
  for (const [name, bytes] of members) {
    signal.throwIfAborted()
    library.push({
      path: '/' + name,
      mode: Mode.Data,
      bytes: bytes.length,
      sha256: await digest(bytes),
    })
  }
  return { members, library }
}

export async function fetchUnit(
  image: Image,
  unit: Unit,
  signal: AbortSignal,
  verified = new Map<string, FileRecord>(),
  reuse?: FileRecord[],
): Promise<Payload> {
  const payload: Payload = { unit }
  const { path, bytes, sha256 } = unit.file
  const source = verified.get(path)
  if (source?.sha256 !== sha256 || source.mode !== unit.file.mode) {
    payload.bytes = await download(image.urls[unit.name]!, bytes, signal)
    if ((await digest(payload.bytes)) !== sha256) throw new Error('Digest mismatch: ' + path)
  }
  if (unit.name !== PYTHON) return payload
  if (reuse) return { ...payload, library: reuse }
  return { ...payload, ...(await library(image, signal)) }
}
