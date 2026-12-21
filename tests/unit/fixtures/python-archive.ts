import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import {
  payloadKey,
  PYTHON,
  ROOT_MOUNT,
  type PayloadDescriptor,
} from '../../../src/session/catalog.ts'

const BLOCK = 512
export const PYTHON_ARGV0 = '/cross-build/wasm32-wasip1/python.wasm'

function encodeHeader(name: string, size: number, type = '0', linkname = ''): Uint8Array {
  const header = new Uint8Array(BLOCK)
  header.set(new TextEncoder().encode(name), 0)
  header.set(new TextEncoder().encode(size.toString(8).padStart(11, '0') + '\0'), 124)
  header.fill(0x20, 148, 156)
  header[156] = type.charCodeAt(0)
  if (linkname) header.set(new TextEncoder().encode(linkname), 157)
  header.set(new TextEncoder().encode('ustar\0'), 257)
  header.set(new TextEncoder().encode('00'), 263)
  const sum = header.reduce((a, b) => a + b, 0)
  header.set(new TextEncoder().encode(sum.toString(8).padStart(6, '0') + '\0 '), 148)
  return header
}

export interface TarOptions {
  readonly family?: string
  readonly name?: string
  readonly mountPath?: string
  readonly url?: string
}

function finalizeTar(
  chunks: readonly Uint8Array[],
  payloadFiles: number,
  payloadBytes: number,
  options: TarOptions,
  defaults: { readonly family: string; readonly name: string; readonly mountPath: string },
): {
  readonly compressed: Uint8Array<ArrayBuffer>
  readonly descriptor: PayloadDescriptor
  readonly dataUrl: string
} {
  const family = options.family ?? defaults.family
  const name = options.name ?? defaults.name
  const mountPath = options.mountPath ?? defaults.mountPath
  const endBlocks = new Uint8Array(BLOCK * 2)
  const tarBytes = chunks.reduce((acc, part) => acc + part.byteLength, endBlocks.byteLength)
  const tar = new Uint8Array(tarBytes)
  let offset = 0
  for (const chunk of chunks) {
    tar.set(chunk, offset)
    offset += chunk.byteLength
  }
  const compressed = new Uint8Array(gzipSync(tar))
  const sha256 = createHash('sha256').update(compressed).digest('hex')
  const dataUrl = 'data:application/gzip;base64,' + Buffer.from(compressed).toString('base64')
  return {
    compressed,
    dataUrl,
    descriptor: {
      key: payloadKey(family, name),
      family,
      name,
      mountPath,
      url: options.url ?? dataUrl,
      sha256,
      compressedBytes: compressed.byteLength,
      tarBytes,
      payloadFiles,
      payloadBytes,
    },
  }
}

export function buildTar(
  entries: readonly (readonly [string, string])[],
  options: TarOptions = {},
): {
  readonly compressed: Uint8Array<ArrayBuffer>
  readonly descriptor: PayloadDescriptor
  readonly dataUrl: string
} {
  const chunks: Uint8Array[] = []
  let payloadBytes = 0
  for (const [entryName, content] of entries) {
    const data = new TextEncoder().encode(content)
    payloadBytes += data.byteLength
    chunks.push(encodeHeader(entryName, data.byteLength), data)
    const pad = (BLOCK - (data.byteLength % BLOCK)) % BLOCK
    if (pad) chunks.push(new Uint8Array(pad))
  }
  return finalizeTar(chunks, entries.length, payloadBytes, options, {
    family: PYTHON,
    name: 'stdlib',
    mountPath: ROOT_MOUNT,
  })
}

export function buildRawTarEntry(
  entryName: string,
  content: string,
  type: string,
  options: TarOptions & { readonly linkname?: string } = {},
): { readonly compressed: Uint8Array<ArrayBuffer>; readonly descriptor: PayloadDescriptor } {
  const data = new TextEncoder().encode(content)
  const chunks: Uint8Array[] = [encodeHeader(entryName, data.byteLength, type, options.linkname)]
  if (data.byteLength) {
    chunks.push(data)
    const pad = (BLOCK - (data.byteLength % BLOCK)) % BLOCK
    if (pad) chunks.push(new Uint8Array(pad))
  }
  return finalizeTar(chunks, 1, Math.max(1, data.byteLength), options, {
    family: 'blender',
    name: 'resources',
    mountPath: '/usr/share/blender/5.2',
  })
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
