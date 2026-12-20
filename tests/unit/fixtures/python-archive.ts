import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import type { ArchiveDescriptor } from '../../../src/session/catalog.ts'

const BLOCK = 512

function encodeHeader(name: string, size: number): Uint8Array {
  const header = new Uint8Array(BLOCK)
  header.set(new TextEncoder().encode(name), 0)
  header.set(new TextEncoder().encode(size.toString(8).padStart(11, '0') + '\0'), 124)
  header.fill(0x20, 148, 156)
  header[156] = '0'.charCodeAt(0)
  header.set(new TextEncoder().encode('ustar\0'), 257)
  header.set(new TextEncoder().encode('00'), 263)
  const sum = header.reduce((a, b) => a + b, 0)
  header.set(new TextEncoder().encode(sum.toString(8).padStart(6, '0') + '\0 '), 148)
  return header
}

export function buildTar(entries: readonly (readonly [string, string])[]): {
  readonly compressed: Uint8Array
  readonly descriptor: ArchiveDescriptor
} {
  const chunks: Uint8Array[] = []
  let payloadBytes = 0
  for (const [name, content] of entries) {
    const data = new TextEncoder().encode(content)
    payloadBytes += data.byteLength
    chunks.push(encodeHeader(name, data.byteLength), data)
    const pad = (BLOCK - (data.byteLength % BLOCK)) % BLOCK
    if (pad) chunks.push(new Uint8Array(pad))
  }
  chunks.push(new Uint8Array(BLOCK * 2))
  const tarBytes = chunks.reduce((acc, part) => acc + part.byteLength, 0)
  const tar = new Uint8Array(tarBytes)
  let offset = 0
  for (const chunk of chunks) {
    tar.set(chunk, offset)
    offset += chunk.byteLength
  }
  const compressed = new Uint8Array(gzipSync(tar))
  const sha256 = createHash('sha256').update(compressed).digest('hex')
  return {
    compressed,
    descriptor: {
      argv0: '/cross-build/wasm32-wasip1/python.wasm',
      sha256,
      compressedBytes: compressed.byteLength,
      tarBytes,
      payloadFiles: entries.length,
      payloadBytes,
    },
  }
}

export const VALID_ENTRIES: readonly (readonly [string, string])[] = [
  ['Lib/os.py', 'name = "posix"\n'],
  ['cross-build/wasm32-wasip1/pybuilddir.txt', 'build/lib.wasi-wasm32-3.15\n'],
  [
    'cross-build/wasm32-wasip1/build/lib.wasi-wasm32-3.15/_sysconfigdata__wasi.py',
    'build_time_vars = {}\n',
  ],
  ['cross-build/wasm32-wasip1/build/lib.wasi-wasm32-3.15/_sysconfig_vars__wasi.json', '{}\n'],
]
