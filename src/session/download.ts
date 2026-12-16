import { readPythonStdlib } from './archive'
import { Mode, PYTHON, type Image, type Unit, type FileRecord } from './catalog'
import { digest } from './disk'

export const SLOTS = 4
export interface RetryPolicy {
  attempts: number
  stallMs: number
  backoffMs: number
}
const RETRY: RetryPolicy = { attempts: 1, stallMs: 30_000, backoffMs: 0 }
export interface Payload {
  unit: Unit
  bytes?: Uint8Array
  library?: FileRecord[]
  members?: ReadonlyMap<string, Uint8Array>
}

export async function download(
  url: string | URL,
  length: number,
  stop: AbortSignal,
  policy = RETRY,
) {
  const abort = new AbortController()
  const signal = AbortSignal.any([stop, abort.signal])
  const timeout = () =>
    setTimeout(() => abort.abort(new Error('Download stalled: ' + url)), policy.stallMs)
  let timer = timeout()
  try {
    signal.throwIfAborted()
    const response = await fetch(url, { signal })
    if (!response.ok || !response.body)
      throw new Error('Download failed (' + response.status + '): ' + url)
    const reader = response.body.getReader()
    const bytes = new Uint8Array(length)
    let offset = 0
    for (;;) {
      const part = await reader.read()
      signal.throwIfAborted()
      if (part.done) break
      if (part.value.length > length - offset) throw new Error('Download length mismatch: ' + url)
      bytes.set(part.value, offset)
      offset += part.value.length
      clearTimeout(timer)
      timer = timeout()
    }
    if (offset !== length) throw new Error('Download length mismatch: ' + url)
    return bytes
  } finally {
    clearTimeout(timer)
    abort.abort()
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
