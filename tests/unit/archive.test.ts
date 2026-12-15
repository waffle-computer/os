import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { buildImage } from '../../scripts/manifest.ts'
import {
  CATALOG_SHA256,
  CATALOG_URL,
  RELEASE_TAG,
  fetchVerifiedCatalog,
  readBoundedBytes,
} from '../../scripts/release-pin.ts'
import { readPythonStdlib } from '../../src/session/archive.ts'
import type { ArchiveDescriptor } from '../../src/session/catalog.ts'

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

function buildTar(entries: readonly (readonly [string, string])[]): {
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
      cpython: '5e58eaad7c58df58dfa8ea549c87996e01dd1077',
      argv0: '/cross-build/wasm32-wasip1/python.wasm',
      sha256,
      compressedBytes: compressed.byteLength,
      tarBytes,
      payloadFiles: entries.length,
      payloadBytes,
    },
  }
}

const VALID_ENTRIES: readonly (readonly [string, string])[] = [
  ['Lib/os.py', 'name = "posix"\n'],
  ['cross-build/wasm32-wasip1/pybuilddir.txt', 'build/lib.wasi-wasm32-3.15\n'],
  [
    'cross-build/wasm32-wasip1/build/lib.wasi-wasm32-3.15/_sysconfigdata__wasi.py',
    'build_time_vars = {}\n',
  ],
  ['cross-build/wasm32-wasip1/build/lib.wasi-wasm32-3.15/_sysconfig_vars__wasi.json', '{}\n'],
]

test('readPythonStdlib unpacks a valid archive and rejects tampered digest or paths', async () => {
  const { compressed, descriptor } = buildTar(VALID_ENTRIES)
  const members = await readPythonStdlib(compressed, descriptor, new AbortController().signal)
  expect(members.size).toBe(VALID_ENTRIES.length)
  expect(new TextDecoder().decode(members.get('Lib/os.py'))).toBe('name = "posix"\n')

  const tampered = new Uint8Array(compressed)
  tampered[tampered.length - 1] = (tampered[tampered.length - 1]! + 1) & 0xff
  await expect(
    readPythonStdlib(tampered, descriptor, new AbortController().signal),
  ).rejects.toThrow('Python archive SHA-256 mismatch')

  const traversal = buildTar(VALID_ENTRIES.concat([['Lib/../escape.py', 'bad']]))
  await expect(
    readPythonStdlib(traversal.compressed, traversal.descriptor, new AbortController().signal),
  ).rejects.toThrow('Unsafe Python tar path')

  const aborted = new AbortController()
  aborted.abort(new Error('cancelled'))
  await expect(readPythonStdlib(compressed, descriptor, aborted.signal)).rejects.toThrow(
    'cancelled',
  )
})

test('fetchVerifiedCatalog rejects an altered catalog pin or altered payload', async () => {
  const fakePayload = new TextEncoder().encode('{"schema":"waffle-program-release/4"}')
  const fakeFetch = (async () =>
    new Response(fakePayload, { status: 200 })) as unknown as typeof fetch

  await expect(
    fetchVerifiedCatalog({ url: CATALOG_URL, sha256: CATALOG_SHA256, fetchImpl: fakeFetch }),
  ).rejects.toThrow('SHA-256 mismatch')

  await expect(fetchVerifiedCatalog({ url: CATALOG_URL, sha256: '0'.repeat(64) })).rejects.toThrow(
    'SHA-256 mismatch',
  )
})

test('readBoundedBytes cancels the underlying stream when a response crosses maxBytes', async () => {
  let cancelCount = 0
  let pulls = 0
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1
      controller.enqueue(new Uint8Array(64))
    },
    cancel() {
      cancelCount += 1
    },
  })
  const response = new Response(stream, { status: 200 })
  await expect(readBoundedBytes(response, 100, 'oversized-stream')).rejects.toThrow(
    'oversized-stream exceeded 100 bytes',
  )
  expect(cancelCount).toBe(1)
  expect(pulls).toBe(2)
})

test('changing only catalog assetBase changes delivery URLs without changing image identity', async () => {
  const catalog = await fetchVerifiedCatalog()
  const mirrorBase = `https://mirror.example/v1/program-releases/${RELEASE_TAG}/`
  const primary = buildImage(catalog)
  const mirrored = buildImage({ ...catalog, assetBase: mirrorBase })
  expect(mirrored.id).toBe(primary.id)
  expect(mirrored.archive).toEqual(primary.archive)
  expect(mirrored.archiveUrl).not.toBe(primary.archiveUrl)
  expect(mirrored.archiveUrl.startsWith(mirrorBase)).toBe(true)
  expect(mirrored.urls['ls']).not.toBe(primary.urls['ls'])
  expect(mirrored.urls['ls']?.startsWith(mirrorBase)).toBe(true)
})
