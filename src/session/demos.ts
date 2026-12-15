import { Errno, type RootedFilesystem, type RuntimeFilesystem } from '@waffle-os/runtime'
import { Mode } from './catalog'
import {
  DEMO_FILE_PATTERN,
  DEMO_MANIFEST_MAX_BYTES,
  DEMO_MANIFEST_SCHEMA,
  DEMO_MANIFEST_URL,
  DEMO_MAX_BYTES,
  DEMO_SHA256_PATTERN,
  DEMO_URL_PREFIX,
  DEMO_WASM_EXTENSION,
  hasWasmMagic,
  isValidDemoName,
  WASM_MAGIC,
  type PreviewDemoEntry,
} from './demo-contract'
import { decode, digest, errno, Kind, rooted, stat, write } from './disk'

export {
  DEMO_MANIFEST_MAX_BYTES,
  DEMO_MANIFEST_SCHEMA,
  DEMO_MANIFEST_URL,
  DEMO_MAX_BYTES,
  type PreviewDemoEntry,
}

export const DEMO_CACHE_DIR = '/var/cache/waffle-demos'
const DEMO_CACHE_ROOT_PARTS = ['var', 'cache', 'waffle-demos'] as const
const DEMO_CACHE_REL = 'var/cache/waffle-demos'
const DEMO_HASH_PREFIX_LEN = 16
const READ_ACCESS = 'read'
const READ_CHUNK_BYTES = 512 * 1024

const HttpStatus = {
  NotFound: 404,
} as const

const CacheStatus = {
  Valid: 'valid',
  Missing: 'missing',
  Mismatch: 'mismatch',
  Conflict: 'conflict',
} as const

const ManifestFetchKind = {
  Loaded: 'loaded',
  Absent: 'absent',
  Transient: 'transient',
} as const

type EntryVersion = Awaited<ReturnType<RootedFilesystem['stat']>>['version']

type CachedCheck =
  | { readonly kind: typeof CacheStatus.Valid }
  | { readonly kind: typeof CacheStatus.Missing }
  | { readonly kind: typeof CacheStatus.Mismatch; readonly version: EntryVersion }
  | { readonly kind: typeof CacheStatus.Conflict }

type ManifestFetchResult =
  | {
      readonly kind: typeof ManifestFetchKind.Loaded
      readonly entries: ReadonlyMap<string, PreviewDemoEntry>
    }
  | { readonly kind: typeof ManifestFetchKind.Absent }
  | { readonly kind: typeof ManifestFetchKind.Transient }

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export interface PreviewDemosOptions {
  readonly fetchImpl?: FetchLike
  readonly manifestUrl?: string
  readonly baseUrl?: string
  readonly maxWasmBytes?: number
}

export function demoCacheFileName(entry: Pick<PreviewDemoEntry, 'name' | 'sha256'>): string {
  return `${entry.name}-${entry.sha256.slice(0, DEMO_HASH_PREFIX_LEN)}${DEMO_WASM_EXTENSION}`
}

export function demoCachePath(entry: Pick<PreviewDemoEntry, 'name' | 'sha256'>): string {
  return `${DEMO_CACHE_DIR}/${demoCacheFileName(entry)}`
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
}

function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(abortReason(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

function parseEntry(raw: unknown, maxWasmBytes: number): PreviewDemoEntry | null {
  if (typeof raw !== 'object' || raw === null) return null
  const record = raw as Record<string, unknown>
  const { name, file, bytes, sha256 } = record
  if (typeof name !== 'string' || !isValidDemoName(name)) return null
  if (typeof file !== 'string' || !DEMO_FILE_PATTERN.test(file)) return null
  if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes)) return null
  if (bytes < WASM_MAGIC.length || bytes > maxWasmBytes) return null
  if (typeof sha256 !== 'string' || !DEMO_SHA256_PATTERN.test(sha256)) return null
  return { name, file, bytes, sha256 }
}

function parseManifest(
  bytes: Uint8Array,
  maxWasmBytes: number,
): ReadonlyMap<string, PreviewDemoEntry> | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(decode(bytes))
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const record = parsed as Record<string, unknown>
  if (record.schema !== DEMO_MANIFEST_SCHEMA || !Array.isArray(record.commands)) return null
  const entries = new Map<string, PreviewDemoEntry>()
  for (const item of record.commands) {
    const entry = parseEntry(item, maxWasmBytes)
    if (!entry || entries.has(entry.name)) return null
    entries.set(entry.name, entry)
  }
  return entries
}

async function readStreamChunks(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  maxBytes: number,
  label: string,
  signal?: AbortSignal,
): Promise<{ readonly parts: readonly Uint8Array[]; readonly total: number }> {
  const parts: Uint8Array[] = []
  let total = 0
  for (;;) {
    signal?.throwIfAborted()
    const next = signal ? await awaitWithSignal(reader.read(), signal) : await reader.read()
    if (next.done) break
    total += next.value.byteLength
    if (total > maxBytes) throw new Error(`${label} exceeded ${maxBytes} bytes`)
    parts.push(next.value)
  }
  return { parts, total }
}

async function readBounded(
  response: Response,
  maxBytes: number,
  label: string,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (!response.ok || !response.body) {
    throw new Error(`${label} returned ${response.status}`)
  }
  const reader = response.body.getReader()
  let read: { readonly parts: readonly Uint8Array[]; readonly total: number }
  try {
    read = await readStreamChunks(reader, maxBytes, label, signal)
  } catch (error) {
    await reader.cancel(error).catch(() => {})
    throw error
  } finally {
    reader.releaseLock()
  }
  const output = new Uint8Array(read.total)
  let offset = 0
  for (const part of read.parts) {
    output.set(part, offset)
    offset += part.byteLength
  }
  return output
}

async function ensureDirSegment(root: RootedFilesystem, path: string): Promise<void> {
  const existing = await stat(root, path)
  if (existing) {
    if (existing.kind !== Kind.Directory) throw new Error(`Expected directory at /${path}`)
    return
  }
  try {
    await root.mkdir(path, { mode: Mode.Executable })
  } catch (error) {
    if (errno(error) !== Errno.EEXIST) throw error
    const raced = await stat(root, path)
    if (raced?.kind !== Kind.Directory) throw new Error(`Expected directory at /${path}`)
  }
}

async function ensureDemoCacheDir(root: RootedFilesystem, signal: AbortSignal): Promise<void> {
  let current = ''
  for (const segment of DEMO_CACHE_ROOT_PARTS) {
    signal.throwIfAborted()
    current = current ? `${current}/${segment}` : segment
    await ensureDirSegment(root, current)
  }
}

async function readExactBytes(
  file: Awaited<ReturnType<RootedFilesystem['open']>>,
  expectedBytes: number,
  signal: AbortSignal,
): Promise<Uint8Array | null> {
  const output = new Uint8Array(expectedBytes)
  let offset = 0
  while (offset < expectedBytes) {
    signal.throwIfAborted()
    const end = Math.min(offset + READ_CHUNK_BYTES, expectedBytes)
    const count = await file.read(output.subarray(offset, end))
    if (count <= 0) return null
    offset += count
  }
  const extra = new Uint8Array(1)
  if ((await file.read(extra)) !== 0) return null
  return output
}

async function openForRead(
  root: RootedFilesystem,
  relPath: string,
): Promise<Awaited<ReturnType<RootedFilesystem['open']>> | undefined> {
  try {
    return await root.open(relPath, { access: READ_ACCESS })
  } catch (error) {
    if (errno(error) === Errno.ENOENT) return undefined
    throw error
  }
}

async function inspectCachedDemo(
  root: RootedFilesystem,
  relPath: string,
  entry: PreviewDemoEntry,
  signal: AbortSignal,
): Promise<CachedCheck> {
  signal.throwIfAborted()
  const info = await stat(root, relPath)
  if (!info) return { kind: CacheStatus.Missing }
  if (info.kind !== Kind.File) return { kind: CacheStatus.Conflict }
  if ((info.mode & Mode.Permissions) !== Mode.Executable || info.size !== BigInt(entry.bytes)) {
    return { kind: CacheStatus.Mismatch, version: info.version }
  }
  const file = await openForRead(root, relPath)
  if (!file) return { kind: CacheStatus.Missing }
  let bytes: Uint8Array | null
  try {
    bytes = await readExactBytes(file, entry.bytes, signal)
  } finally {
    await file.close()
  }
  if (!bytes || !hasWasmMagic(bytes) || (await digest(bytes)) !== entry.sha256) {
    return { kind: CacheStatus.Mismatch, version: info.version }
  }
  return { kind: CacheStatus.Valid }
}

async function tryRenameNoReplace(
  root: RootedFilesystem,
  tempRel: string,
  finalRel: string,
): Promise<boolean> {
  try {
    await root.rename(tempRel, finalRel, { noReplace: true })
    return true
  } catch (error) {
    if (errno(error) === Errno.EEXIST) return false
    throw error
  }
}

async function unlinkStaleVersion(
  root: RootedFilesystem,
  relPath: string,
  version: EntryVersion,
): Promise<void> {
  try {
    await root.unlink(relPath, { ifVersion: version })
  } catch (error) {
    const code = errno(error)
    if (code === Errno.ENOENT || code === Errno.ESTALE) return
    throw error
  }
}

async function publishVerifiedTemp(
  root: RootedFilesystem,
  tempRel: string,
  finalRel: string,
  entry: PreviewDemoEntry,
  signal: AbortSignal,
): Promise<void> {
  if (await tryRenameNoReplace(root, tempRel, finalRel)) return
  const existing = await inspectCachedDemo(root, finalRel, entry, signal)
  if (existing.kind === CacheStatus.Valid) {
    await root.unlink(tempRel).catch(() => {})
    return
  }
  if (existing.kind === CacheStatus.Conflict) {
    throw new Error(`Expected regular file at /${finalRel}`)
  }
  if (existing.kind === CacheStatus.Mismatch) {
    await unlinkStaleVersion(root, finalRel, existing.version)
  }
  if (await tryRenameNoReplace(root, tempRel, finalRel)) return
  const raced = await inspectCachedDemo(root, finalRel, entry, signal)
  if (raced.kind === CacheStatus.Valid) {
    await root.unlink(tempRel).catch(() => {})
    return
  }
  throw new Error(`Could not publish verified preview demo at /${finalRel}`)
}

async function installAtomically(
  fs: RuntimeFilesystem,
  entry: PreviewDemoEntry,
  bytes: Uint8Array,
  signal: AbortSignal,
): Promise<string> {
  const fileName = demoCacheFileName(entry)
  const finalRel = `${DEMO_CACHE_REL}/${fileName}`
  const tempRel = `${DEMO_CACHE_REL}/.${entry.name}.${crypto.randomUUID()}.tmp`
  await rooted(fs, async (root) => {
    await ensureDemoCacheDir(root, signal)
    try {
      await write(root, tempRel, bytes, Mode.Executable, signal)
      signal.throwIfAborted()
      await publishVerifiedTemp(root, tempRel, finalRel, entry, signal)
    } catch (error) {
      await root.unlink(tempRel).catch(() => {})
      throw error
    }
  })
  return `${DEMO_CACHE_DIR}/${fileName}`
}

export class PreviewDemos {
  private readonly fetchImpl: FetchLike
  private readonly manifestUrl: string
  private readonly baseUrl: string
  private readonly maxWasmBytes: number
  private manifest?: Promise<ReadonlyMap<string, PreviewDemoEntry> | null>

  constructor(options: PreviewDemosOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init))
    this.manifestUrl = options.manifestUrl ?? DEMO_MANIFEST_URL
    this.baseUrl = options.baseUrl ?? DEMO_URL_PREFIX
    this.maxWasmBytes = options.maxWasmBytes ?? DEMO_MAX_BYTES
  }

  private async fetchManifest(): Promise<ManifestFetchResult> {
    let response: Response
    try {
      response = await this.fetchImpl(this.manifestUrl, { redirect: 'error' })
    } catch {
      return { kind: ManifestFetchKind.Transient }
    }
    if (response.status === HttpStatus.NotFound) {
      return { kind: ManifestFetchKind.Absent }
    }
    if (!response.ok || !response.body) {
      return { kind: ManifestFetchKind.Transient }
    }
    let bytes: Uint8Array
    try {
      bytes = await readBounded(response, DEMO_MANIFEST_MAX_BYTES, this.manifestUrl)
    } catch {
      return { kind: ManifestFetchKind.Transient }
    }
    const entries = parseManifest(bytes, this.maxWasmBytes)
    if (!entries) return { kind: ManifestFetchKind.Absent }
    return { kind: ManifestFetchKind.Loaded, entries }
  }

  private startManifestFetch(): Promise<ReadonlyMap<string, PreviewDemoEntry> | null> {
    const pending = this.fetchManifest().then((result) => {
      if (result.kind === ManifestFetchKind.Loaded) return result.entries
      if (result.kind === ManifestFetchKind.Transient && this.manifest === pending) {
        this.manifest = undefined
      }
      return null
    })
    this.manifest = pending
    return pending
  }

  private loadManifest(signal: AbortSignal): Promise<ReadonlyMap<string, PreviewDemoEntry> | null> {
    signal.throwIfAborted()
    const pending = this.manifest ?? this.startManifestFetch()
    return awaitWithSignal(pending, signal)
  }

  async resolve(
    fs: RuntimeFilesystem,
    name: string,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    if (!isValidDemoName(name)) return undefined
    const manifest = await this.loadManifest(signal)
    if (!manifest) return undefined
    const entry = manifest.get(name)
    if (!entry) return undefined

    const fileName = demoCacheFileName(entry)
    const finalRel = `${DEMO_CACHE_REL}/${fileName}`
    const finalAbs = `${DEMO_CACHE_DIR}/${fileName}`
    const cached = await rooted(fs, (root) => inspectCachedDemo(root, finalRel, entry, signal))
    if (cached.kind === CacheStatus.Valid) return finalAbs
    if (cached.kind === CacheStatus.Conflict) {
      throw new Error(`Expected regular file at ${finalAbs}`)
    }

    signal.throwIfAborted()
    const url = `${this.baseUrl}${entry.file}`
    const response = await this.fetchImpl(url, { redirect: 'error', signal })
    const bytes = await readBounded(response, this.maxWasmBytes, url, signal)
    if (bytes.byteLength !== entry.bytes) {
      throw new Error(`Preview demo ${name} size mismatch`)
    }
    if (!hasWasmMagic(bytes)) {
      throw new Error(`Preview demo ${name} is not a WebAssembly binary`)
    }
    if ((await digest(bytes)) !== entry.sha256) {
      throw new Error(`Preview demo ${name} SHA-256 mismatch`)
    }

    return installAtomically(fs, entry, bytes, signal)
  }
}
