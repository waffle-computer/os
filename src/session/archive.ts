import {
  FASTFETCH_CONFIG_PATH,
  mountMemberPath,
  PAYLOAD_NAME_PATTERN,
  PYTHON_LIBRARY,
  PYTHON_STDLIB_KEY,
  validPayloadPath,
  validPayloadPlacement,
  type PayloadDescriptor,
} from './catalog.ts'
import { digest } from './disk.ts'
import { withPageTurns } from './page-turn.ts'

const MOUNTED_OS_PY = PYTHON_LIBRARY + 'os.py'
const MOUNTED_GENERATED = PYTHON_LIBRARY + 'lib-dynload/'
const SHA256_PATTERN = /^[a-f0-9]{64}$/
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

function checkDescriptor(descriptor: PayloadDescriptor) {
  const { key, family, name, sha256, approvedMember } = descriptor
  const { tarBytes, payloadFiles, payloadBytes, compressedBytes } = descriptor
  if (
    !PAYLOAD_NAME_PATTERN.test(family) ||
    !PAYLOAD_NAME_PATTERN.test(name) ||
    !validPayloadPlacement(descriptor) ||
    (approvedMember && !SHA256_PATTERN.test(approvedMember.sha256)) ||
    !SHA256_PATTERN.test(sha256)
  ) {
    throw new Error('Invalid payload identity: ' + key)
  }
  for (const count of [tarBytes, payloadFiles, payloadBytes, compressedBytes]) {
    if (!Number.isSafeInteger(count) || count <= 0)
      throw new Error('Invalid payload length: ' + key)
  }
  if (tarBytes < END || tarBytes % BLOCK !== 0) {
    throw new Error('Invalid payload tar length: ' + key)
  }
}

function safePath(path: string) {
  if (/[\\\0]/.test(path) || path.split('/').some((part) => !part || part === '.' || part === '..'))
    throw new Error('Unsafe payload tar path: ' + path)
  return path
}

function isZero(bytes: Uint8Array, start = 0, end = bytes.length) {
  for (let index = start; index < end; index++) {
    if (bytes[index] !== 0) return false
  }
  return true
}

function sumOf(bytes: Uint8Array) {
  let sum = 0
  for (let index = 0; index < bytes.length; index++) sum += bytes[index]!
  return sum
}

function field(bytes: Uint8Array) {
  const end = bytes.indexOf(0)
  if (end < 0) return decoder.decode(bytes)
  if (!isZero(bytes, end)) throw new Error('Nonzero tar name padding')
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
    !isZero(header, Header.Type + 1, Header.Magic) ||
    !isZero(header, Header.VersionEnd, Header.Prefix) ||
    !isZero(header, Header.PrefixEnd)
  ) {
    throw new Error('Unexpected tar link or metadata')
  }
  const sum = decoder.decode(header.subarray(Header.Checksum, Header.Type))
  header.fill(SPACE, Header.Checksum, Header.Type)
  if (!/^[0-7]{6}\0 $/.test(sum) || parseInt(sum, 8) !== sumOf(header)) {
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
    let slash = path.indexOf('/', 1)
    while (slash !== -1) {
      if (files.has(path.slice(0, slash)))
        throw new Error('Payload file is also a directory: ' + path)
      slash = path.indexOf('/', slash + 1)
    }
  }
}

function checkPythonInventory(files: ReadonlyMap<string, Uint8Array>) {
  if (!files.has(MOUNTED_OS_PY)) throw new Error('Missing Python os.py')
  const generated = Array.from(files.keys())
    .filter((path) => path.startsWith(MOUNTED_GENERATED))
    .map((path) => path.slice(MOUNTED_GENERATED.length))
  if (!generated.some((name) => /^_sysconfigdata_[^/]*\.py$/.test(name))) {
    throw new Error('Missing generated sysconfig module')
  }
  if (!generated.some((name) => /^_sysconfig_vars_[^/]*\.json$/.test(name))) {
    throw new Error('Missing generated sysconfig JSON')
  }
}

class PayloadTar {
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

  constructor(private readonly descriptor: PayloadDescriptor) {}

  push(chunk: Uint8Array) {
    if (chunk.length > this.descriptor.tarBytes - this.offset) {
      throw new Error('Excess payload tar bytes')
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
        if (!isZero(part)) throw new Error('Nonzero tar padding')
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
    if (isZero(this.header)) {
      this.endBlocks++
      if (this.pax || remaining !== END - BLOCK * this.endBlocks) {
        throw new Error('Invalid payload tar end blocks')
      }
      return
    }
    if (this.endBlocks) throw new Error('Trailing payload tar data')
    const size = headerSize(this.header)
    const raw = headerName(this.header)
    const type = String.fromCharCode(this.header[Header.Type]!)
    if (size > remaining - END) throw new Error('Truncated payload tar member')
    this.readingPax = type === TarType.Pax
    if (this.readingPax) {
      if (this.descriptor.approvedMember) throw new Error('Unexpected config PAX header')
      if (this.pax || !size || size > PAX_LIMIT) throw new Error('Invalid payload PAX header')
      this.target = new Uint8Array(size)
      return
    }
    if (type !== TarType.File) throw new Error('Expected a regular payload tar file')
    this.file(this.pax ?? raw, size)
    this.pax = undefined
  }

  private file(rawPath: string, size: number) {
    if (this.descriptor.key === PYTHON_STDLIB_KEY && !('/' + rawPath).startsWith(PYTHON_LIBRARY))
      throw new Error('Unexpected payload tar path: ' + rawPath)
    if (/\.wasm$/i.test(rawPath) || /-symbols\.[^/]*$/.test(rawPath)) {
      throw new Error('Unexpected payload tar path: ' + rawPath)
    }
    const path = mountMemberPath(this.descriptor.mountPath, rawPath)
    if (!validPayloadPath(path, this.descriptor.key))
      throw new Error('Unsafe payload tar path: ' + path)
    if (this.files.has(path)) throw new Error('Duplicate payload tar path: ' + path)
    if (
      this.files.size >= this.descriptor.payloadFiles ||
      size > this.descriptor.payloadBytes - this.total
    ) {
      throw new Error('Excess payload')
    }
    this.total += size
    const bytes = new Uint8Array(size)
    this.files.set(path, bytes)
    if (size) this.target = bytes
  }

  finish(): ReadonlyMap<string, Uint8Array> {
    if (this.offset !== this.descriptor.tarBytes || this.endBlocks !== END_BLOCKS) {
      throw new Error('Truncated payload tar')
    }
    if (
      this.total !== this.descriptor.payloadBytes ||
      this.files.size !== this.descriptor.payloadFiles
    ) {
      throw new Error('Payload totals differ')
    }
    checkNoFileDirectoryCollision(this.files)
    if (this.descriptor.key === PYTHON_STDLIB_KEY) checkPythonInventory(this.files)
    return this.files
  }
}

function writeCompressed(
  writer: WritableStreamDefaultWriter<BufferSource>,
  bytes: Uint8Array<ArrayBuffer>,
  signal: AbortSignal,
) {
  return withPageTurns(signal, async (nextTurn) => {
    for (let offset = 0; offset < bytes.length; offset += INPUT_CHUNK) {
      if (offset && offset % INPUT_PER_TURN === 0) await nextTurn()
      signal.throwIfAborted()
      await writer.write(bytes.subarray(offset, offset + INPUT_CHUNK))
    }
    await writer.close()
  })
}

async function readTar(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  descriptor: PayloadDescriptor,
  signal: AbortSignal,
) {
  const tar = new PayloadTar(descriptor)
  for (;;) {
    const part = await reader.read()
    signal.throwIfAborted()
    if (part.done) break
    tar.push(part.value)
  }
  const files = tar.finish()
  const approved = descriptor.approvedMember
  if (!approved) return files
  const bytes = files.get(FASTFETCH_CONFIG_PATH)
  if (!bytes || bytes.length !== approved.bytes || (await digest(bytes)) !== approved.sha256)
    throw new Error('Unapproved Fastfetch configuration')
  return files
}

/** The caller must leave `archive` alone until this settles. It is checked first, then read. */
export async function readPayloadArchive(
  archive: Uint8Array<ArrayBuffer>,
  descriptor: PayloadDescriptor,
  signal: AbortSignal,
): Promise<ReadonlyMap<string, Uint8Array>> {
  checkDescriptor(descriptor)
  signal.throwIfAborted()
  if (archive.byteLength !== descriptor.compressedBytes) {
    throw new Error('Payload archive byte count mismatch')
  }
  if ((await digest(archive)) !== descriptor.sha256) {
    throw new Error('Payload archive SHA-256 mismatch')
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
    const input = writeCompressed(writer, archive, stop).catch((error) => {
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
