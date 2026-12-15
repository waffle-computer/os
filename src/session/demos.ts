import type { RootedFilesystem, RuntimeFilesystem } from '@waffle-os/runtime'
import { Mode } from './catalog'
import { decode, digest, Kind, rooted, stat, write } from './disk'
import { HOME } from './storage'

export const DEMO_MANIFEST_SCHEMA = 'waffle-os-preview-demos/1'
export const DEMO_MANIFEST_URL = '/demos/manifest.json'
const DEMO_URL_PREFIX = '/demos/'
const LOCAL_BIN_ROOT_PARTS = ['home', 'user', '.local', 'bin'] as const
const LOCAL_BIN_REL = 'home/user/.local/bin'
const LOCAL_BIN_ABS = `${HOME}/.local/bin`
const DEMO_MAX_MANIFEST_BYTES = 1 * 1024 * 1024
const DEMO_MAX_WASM_BYTES = 64 * 1024 * 1024
const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d] as const
const DEMO_NAME_PATTERN = /^[A-Za-z0-9._-]+$/
const DEMO_FILE_PATTERN = /^[A-Za-z0-9._-]+\.wasm$/
const DEMO_SHA256_PATTERN = /^[0-9a-f]{64}$/

export interface PreviewDemoEntry {
  readonly name: string
  readonly file: string
  readonly bytes: number
  readonly sha256: string
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export interface PreviewDemosOptions {
  readonly fetchImpl?: FetchLike
  readonly manifestUrl?: string
  readonly baseUrl?: string
  readonly maxWasmBytes?: number
}

function isValidDemoName(name: string): boolean {
  return name.length > 0 && name !== '.' && name !== '..' && DEMO_NAME_PATTERN.test(name)
}

function hasWasmMagic(bytes: Uint8Array): boolean {
  if (bytes.byteLength < WASM_MAGIC.length) return false
  return WASM_MAGIC.every((expected, index) => bytes[index] === expected)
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
  text: string,
  maxWasmBytes: number,
): ReadonlyMap<string, PreviewDemoEntry> | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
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

async function readBounded(
  response: Response,
  maxBytes: number,
  label: string,
  signal: AbortSignal,
): Promise<Uint8Array> {
  if (!response.ok || !response.body) {
    throw new Error(`${label} returned ${response.status}`)
  }
  const reader = response.body.getReader()
  const parts: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      signal.throwIfAborted()
      const next = await reader.read()
      if (next.done) break
      total += next.value.byteLength
      if (total > maxBytes) throw new Error(`${label} exceeded ${maxBytes} bytes`)
      parts.push(next.value)
    }
  } catch (error) {
    await reader.cancel(error).catch(() => {})
    throw error
  } finally {
    reader.releaseLock()
  }
  const output = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    output.set(part, offset)
    offset += part.byteLength
  }
  return output
}

async function ensureLocalBinDir(root: RootedFilesystem, signal: AbortSignal): Promise<void> {
  let current = ''
  for (const segment of LOCAL_BIN_ROOT_PARTS) {
    signal.throwIfAborted()
    current = current ? `${current}/${segment}` : segment
    const entry = await stat(root, current)
    if (!entry) {
      await root.mkdir(current, { mode: Mode.Executable })
      continue
    }
    if (entry.kind !== Kind.Directory) throw new Error(`Expected directory at /${current}`)
  }
}

async function installAtomically(
  fs: RuntimeFilesystem,
  name: string,
  bytes: Uint8Array,
  signal: AbortSignal,
): Promise<string> {
  const finalRel = `${LOCAL_BIN_REL}/${name}`
  const tempRel = `${LOCAL_BIN_REL}/.${name}.${crypto.randomUUID()}.tmp`
  await rooted(fs, async (root) => {
    await ensureLocalBinDir(root, signal)
    try {
      await write(root, tempRel, bytes, Mode.Executable, signal)
      signal.throwIfAborted()
      await root.rename(tempRel, finalRel)
    } catch (error) {
      await root.unlink(tempRel).catch(() => {})
      throw error
    }
  })
  return `${LOCAL_BIN_ABS}/${name}`
}

async function hasInstalledDemo(fs: RuntimeFilesystem, name: string): Promise<boolean> {
  return rooted(fs, async (root) => {
    const entry = await stat(root, `${LOCAL_BIN_REL}/${name}`)
    return entry?.kind === Kind.File
  })
}

export class PreviewDemos {
  private readonly fetchImpl: FetchLike
  private readonly manifestUrl: string
  private readonly baseUrl: string
  private readonly maxWasmBytes: number
  private manifest?: Promise<ReadonlyMap<string, PreviewDemoEntry> | null>
  private readonly installed = new Map<string, string>()

  constructor(options: PreviewDemosOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init))
    this.manifestUrl = options.manifestUrl ?? DEMO_MANIFEST_URL
    this.baseUrl = options.baseUrl ?? DEMO_URL_PREFIX
    this.maxWasmBytes = options.maxWasmBytes ?? DEMO_MAX_WASM_BYTES
  }

  private async fetchManifest(
    signal: AbortSignal,
  ): Promise<ReadonlyMap<string, PreviewDemoEntry> | null> {
    signal.throwIfAborted()
    let response: Response
    try {
      response = await this.fetchImpl(this.manifestUrl, { redirect: 'error', signal })
    } catch (error) {
      if (signal.aborted) throw error
      return null
    }
    if (!response.ok || !response.body) return null
    try {
      const bytes = await readBounded(response, DEMO_MAX_MANIFEST_BYTES, this.manifestUrl, signal)
      return parseManifest(decode(bytes), this.maxWasmBytes)
    } catch (error) {
      if (signal.aborted) throw error
      return null
    }
  }

  private loadManifest(signal: AbortSignal): Promise<ReadonlyMap<string, PreviewDemoEntry> | null> {
    if (this.manifest) return this.manifest
    const pending = this.fetchManifest(signal).catch((error) => {
      if (this.manifest === pending) this.manifest = undefined
      throw error
    })
    this.manifest = pending
    return pending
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

    const installPath = `${LOCAL_BIN_ABS}/${name}`
    if (this.installed.get(name) === entry.sha256 && (await hasInstalledDemo(fs, name))) {
      return installPath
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

    const installedPath = await installAtomically(fs, name, bytes, signal)
    this.installed.set(name, entry.sha256)
    return installedPath
  }
}
