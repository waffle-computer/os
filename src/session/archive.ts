import type { ArchiveDescriptor } from './catalog'
import { digest } from './disk'

const BUILD_DIRECTORY = 'build/lib.wasi-wasm32-3.15'
const BUILD_PREFIX = 'cross-build/wasm32-wasip1'
const MARKER = `${BUILD_PREFIX}/pybuilddir.txt`
const GENERATED = `${BUILD_PREFIX}/${BUILD_DIRECTORY}/`
const BLOCK = 512
const END_BLOCKS = 2
const END = BLOCK * END_BLOCKS
const PAX_LIMIT = 4096
const INPUT_CHUNK = 64 * 1024
const INPUT_PER_TURN = 8 * INPUT_CHUNK
const SPACE = 0x20
const TarType = { File: '0', Pax: 'x' } as const
const Header = {
  NameEnd: 100,
  Size: 124,
  SizeEnd: 136,
  Checksum: 148,
  Type: 156,
  Magic: 257,
  Version: 263,
  VersionEnd: 265,
  Prefix: 345,
  PrefixEnd: 500,
} as const
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function checkDescriptor(descriptor: ArchiveDescriptor) {
  const { tarBytes, payloadFiles, payloadBytes, compressedBytes, argv0, sha256 } = descriptor
  if (!argv0.startsWith('/') || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error('Invalid Python stdlib identity')
  }
  for (const count of [tarBytes, payloadFiles, payloadBytes, compressedBytes]) {
    if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid Python stdlib length')
  }
}

function safePath(path: string) {
  if (/[\\\0]/.test(path) || path.split('/').some((part) => !part || part === '.' || part === '..'))
    throw new Error('Unsafe Python tar path: ' + path)
  return path
}

function field(bytes: Uint8Array) {
  const end = bytes.indexOf(0)
  if (end < 0) return decoder.decode(bytes)
  if (bytes.subarray(end).some(Boolean)) throw new Error('Nonzero tar name padding')
  return decoder.decode(bytes.subarray(0, end))
}

function headerName(header: Uint8Array) {
  const name = safePath(field(header.subarray(0, Header.NameEnd)))
  const prefix = field(header.subarray(Header.Prefix, Header.PrefixEnd))
  return prefix ? safePath(`${prefix}/${name}`) : name
}

function headerSize(header: Uint8Array) {
  if (
    decoder.decode(header.subarray(Header.Magic, Header.Version)) !== 'ustar\0' ||
    decoder.decode(header.subarray(Header.Version, Header.VersionEnd)) !== '00'
  ) {
    throw new Error('Invalid ustar magic or version')
  }
  if (
    header.subarray(Header.Type + 1, Header.Magic).some(Boolean) ||
    header.subarray(Header.VersionEnd, Header.Prefix).some(Boolean) ||
    header.subarray(Header.PrefixEnd).some(Boolean)
  ) {
    throw new Error('Unexpected tar link or metadata')
  }
  const sum = decoder.decode(header.subarray(Header.Checksum, Header.Type))
  header.fill(SPACE, Header.Checksum, Header.Type)
  if (!/^[0-7]{6}\0 $/.test(sum) || parseInt(sum, 8) !== header.reduce((a, b) => a + b, 0)) {
    throw new Error('Invalid tar checksum')
  }
  const size = decoder.decode(header.subarray(Header.Size, Header.SizeEnd))
  if (!/^[0-7]{11}\0$/.test(size)) throw new Error('Invalid tar size')
  return parseInt(size, 8)
}

function paxPath(bytes: Uint8Array) {
  const record = decoder.decode(bytes)
  const prefix = `${bytes.length} path=`
  if (
    !record.startsWith(prefix) ||
    !record.endsWith('\n') ||
    record.indexOf('\n') !== record.length - 1
  ) {
    throw new Error('Invalid local PAX path record')
  }
  return safePath(record.slice(prefix.length, -1))
}

function checkNoFileDirectoryCollision(files: ReadonlyMap<string, Uint8Array>) {
  for (const path of files.keys()) {
    let slash = path.indexOf('/')
    while (slash !== -1) {
      if (files.has(path.slice(0, slash)))
        throw new Error('Python file is also a directory: ' + path)
      slash = path.indexOf('/', slash + 1)
    }
  }
}

function checkInventory(files: ReadonlyMap<string, Uint8Array>) {
  const marker = files.get(MARKER)
  if (!files.has('Lib/os.py') || !marker || decoder.decode(marker).trim() !== BUILD_DIRECTORY) {
    throw new Error('Missing Python os.py or invalid pybuilddir.txt')
  }
  const generated = Array.from(files.keys())
    .filter((path) => path.startsWith(GENERATED))
    .map((path) => path.slice(GENERATED.length))
  if (!generated.some((name) => /^_sysconfigdata_[^/]*\.py$/.test(name))) {
    throw new Error('Missing generated sysconfig module')
  }
  if (!generated.some((name) => /^_sysconfig_vars_[^/]*\.json$/.test(name))) {
    throw new Error('Missing generated sysconfig JSON')
  }
  checkNoFileDirectoryCollision(files)
}

class StdlibTar {
  private readonly header = new Uint8Array(BLOCK)
  private readonly files = new Map<string, Uint8Array<ArrayBuffer>>()
  private target = this.header
  private filled = 0
  private offset = 0
  private padding = 0
  private total = 0
  private endBlocks = 0
  private pax: string | undefined
  private readingPax = false

  constructor(private readonly descriptor: ArchiveDescriptor) {}

  push(chunk: Uint8Array) {
    if (chunk.length > this.descriptor.tarBytes - this.offset) {
      throw new Error('Excess Python tar bytes')
    }
    let cursor = 0
    while (cursor < chunk.length) {
      const count = Math.min(
        chunk.length - cursor,
        this.padding || this.target.length - this.filled,
      )
      const part = chunk.subarray(cursor, cursor + count)
      cursor += count
      this.offset += count
      if (this.padding) {
        if (part.some(Boolean)) throw new Error('Nonzero tar padding')
        this.padding -= count
        continue
      }
      this.target.set(part, this.filled)
      this.filled += count
      if (this.filled === this.target.length) this.complete()
    }
  }

  private complete() {
    this.filled = 0
    if (this.target === this.header) return this.nextHeader()
    if (this.readingPax) this.pax = paxPath(this.target)
    this.padding = (BLOCK - (this.target.length % BLOCK)) % BLOCK
    this.target = this.header
  }

  private nextHeader() {
    const remaining = this.descriptor.tarBytes - this.offset
    if (!this.header.some(Boolean)) {
      this.endBlocks++
      if (this.pax || remaining !== END - BLOCK * this.endBlocks) {
        throw new Error('Invalid Python tar end blocks')
      }
      return
    }
    if (this.endBlocks) throw new Error('Trailing Python tar data')
    const size = headerSize(this.header)
    const raw = headerName(this.header)
    const type = String.fromCharCode(this.header[Header.Type]!)
    if (size > remaining - END) throw new Error('Truncated Python tar member')
    this.readingPax = type === TarType.Pax
    if (this.readingPax) {
      if (this.pax || !size || size > PAX_LIMIT) throw new Error('Invalid Python PAX header')
      this.target = new Uint8Array(size)
      return
    }
    if (type !== TarType.File) throw new Error('Expected a regular Python tar file')
    this.file(this.pax ?? raw, size)
    this.pax = undefined
  }

  private file(path: string, size: number) {
    const allowed = path.startsWith('Lib/') || path === MARKER || path.startsWith(GENERATED)
    if (!allowed || /\.wasm$/i.test(path) || /-symbols\.[^/]*$/.test(path)) {
      throw new Error('Unexpected Python tar path: ' + path)
    }
    if (this.files.has(path)) throw new Error('Duplicate Python tar path: ' + path)
    if (
      this.files.size >= this.descriptor.payloadFiles ||
      size > this.descriptor.payloadBytes - this.total
    ) {
      throw new Error('Excess Python payload')
    }
    this.total += size
    const bytes = new Uint8Array(size)
    this.files.set(path, bytes)
    if (size) this.target = bytes
  }

  finish(): ReadonlyMap<string, Uint8Array> {
    if (this.offset !== this.descriptor.tarBytes || this.endBlocks !== END_BLOCKS) {
      throw new Error('Truncated Python tar')
    }
    if (
      this.total !== this.descriptor.payloadBytes ||
      this.files.size !== this.descriptor.payloadFiles
    ) {
      throw new Error('Python payload totals differ')
    }
    checkInventory(this.files)
    return this.files
  }
}

// A stream write can settle entirely in microtasks. Give the page a task
// boundary during inflation so terminal input and Worker replies can run.
async function nextTurn(channel: MessageChannel, signal: AbortSignal) {
  signal.throwIfAborted()
  const turn = Promise.withResolvers<void>()
  const resume = () => turn.resolve()
  channel.port1.onmessage = resume
  signal.addEventListener('abort', resume, { once: true })
  try {
    channel.port2.postMessage(null)
    await turn.promise
  } finally {
    signal.removeEventListener('abort', resume)
  }
}

async function writeCompressed(
  writer: WritableStreamDefaultWriter<BufferSource>,
  bytes: Uint8Array<ArrayBuffer>,
  signal: AbortSignal,
) {
  const channel = new MessageChannel()
  try {
    for (let offset = 0; offset < bytes.length; offset += INPUT_CHUNK) {
      if (offset && offset % INPUT_PER_TURN === 0) await nextTurn(channel, signal)
      signal.throwIfAborted()
      await writer.write(bytes.subarray(offset, offset + INPUT_CHUNK))
    }
    await writer.close()
  } finally {
    channel.port1.close()
    channel.port2.close()
  }
}

async function readTar(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  descriptor: ArchiveDescriptor,
  signal: AbortSignal,
) {
  const tar = new StdlibTar(descriptor)
  for (;;) {
    const part = await reader.read()
    signal.throwIfAborted()
    if (part.done) return tar.finish()
    tar.push(part.value)
  }
}

export async function readPythonStdlib(
  archive: Uint8Array,
  descriptor: ArchiveDescriptor,
  signal: AbortSignal,
): Promise<ReadonlyMap<string, Uint8Array>> {
  checkDescriptor(descriptor)
  signal.throwIfAborted()
  if (archive.byteLength !== descriptor.compressedBytes) {
    throw new Error('Python archive byte count mismatch')
  }
  const bytes = new Uint8Array(archive)
  if ((await digest(bytes)) !== descriptor.sha256) {
    throw new Error('Python archive SHA-256 mismatch')
  }
  signal.throwIfAborted()
  const stream = new DecompressionStream('gzip')
  const writer = stream.writable.getWriter()
  const reader = stream.readable.getReader()
  const controller = new AbortController()
  const stop = AbortSignal.any([signal, controller.signal])
  let cancellation: Promise<unknown> | undefined
  const cancel = () => {
    cancellation ??= Promise.allSettled([reader.cancel(stop.reason), writer.abort(stop.reason)])
  }
  stop.addEventListener('abort', cancel, { once: true })
  try {
    const input = writeCompressed(writer, bytes, stop).catch((error) => {
      controller.abort(error)
      throw error
    })
    const output = readTar(reader, descriptor, stop).catch((error) => {
      controller.abort(error)
      throw error
    })
    const [, result] = await Promise.allSettled([input, output])
    stop.throwIfAborted()
    if (result.status === 'rejected') throw result.reason
    return result.value
  } finally {
    stop.removeEventListener('abort', cancel)
    await cancellation
  }
}
