import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { gunzipSync, gzipSync } from 'node:zlib'
import { BTOP } from '../../scripts/home-defaults.ts'
import { buildImage } from '../../scripts/manifest.ts'
import {
  CATALOG_SHA256,
  CATALOG_URL,
  RELEASE_TAG,
  SELECTED_FAMILIES,
  fetchVerifiedCatalog,
  readBoundedBytes,
} from '../../scripts/release-pin.ts'
import { readPayloadArchive } from '../../src/session/archive.ts'
import { PYTHON_STDLIB_KEY } from '../../src/session/catalog.ts'
import { buildTar, VALID_ENTRIES } from './fixtures/python-archive'

test('readPayloadArchive unpacks a valid archive and rejects tampered digest or paths', async () => {
  const { compressed, descriptor } = buildTar(VALID_ENTRIES)
  const members = await readPayloadArchive(compressed, descriptor, new AbortController().signal)
  expect(members.size).toBe(VALID_ENTRIES.length)
  expect(new TextDecoder().decode(members.get('/usr/local/lib/python3.15/os.py'))).toBe(
    'name = "posix"\n',
  )

  const tampered = new Uint8Array(compressed)
  tampered[tampered.length - 1] = (tampered[tampered.length - 1]! + 1) & 0xff
  await expect(
    readPayloadArchive(tampered, descriptor, new AbortController().signal),
  ).rejects.toThrow('Payload archive SHA-256 mismatch')

  const traversal = buildTar(
    VALID_ENTRIES.concat([['usr/local/lib/python3.15/../escape.py', 'bad']]),
  )
  await expect(
    readPayloadArchive(traversal.compressed, traversal.descriptor, new AbortController().signal),
  ).rejects.toThrow('Unsafe payload tar path')

  const aborted = new AbortController()
  aborted.abort(new Error('cancelled'))
  await expect(readPayloadArchive(compressed, descriptor, aborted.signal)).rejects.toThrow(
    'cancelled',
  )
})

const BLOCK = 512
const HEADER_CHECKSUM = 148
const HEADER_TYPE = 156
const SPACE = 0x20
/** `usr/local/lib/python3.15/os.py` is the first member. Its 15 bytes leave the rest of the second block as padding. */
const FIRST_PADDING = BLOCK + 15

function sealHeader(header: Uint8Array) {
  header.fill(SPACE, HEADER_CHECKSUM, HEADER_TYPE)
  let sum = 0
  for (const byte of header) sum += byte
  header.set(new TextEncoder().encode(sum.toString(8).padStart(6, '0') + '\0 '), HEADER_CHECKSUM)
}

/** Unpacks the valid archive after `edit` changed its tar. The digest matches the changed bytes. */
function unpackEdited(edit: (tar: Uint8Array) => Uint8Array | void) {
  const { compressed, descriptor } = buildTar(VALID_ENTRIES)
  const original = new Uint8Array(gunzipSync(compressed))
  const tar = edit(original) ?? original
  const bytes = new Uint8Array(gzipSync(tar))
  const edited = {
    ...descriptor,
    compressedBytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }
  return readPayloadArchive(bytes, edited, new AbortController().signal)
}

// The first and last byte of every range that must be zero, in the header of the first member.
const RESERVED_BYTES = [157, 256, 265, 344, 500, 511]
const NAME_PADDING_BYTES = [VALID_ENTRIES[0]![0].length + 1, 99]
const PREFIX_PADDING_BYTES = [346, 499]

test('readPayloadArchive rejects one nonzero byte anywhere the tar must be zero', async () => {
  for (const at of RESERVED_BYTES) {
    const edited = unpackEdited((tar) => {
      tar[at] = 1
      sealHeader(tar.subarray(0, BLOCK))
    })
    await expect(edited, `header byte ${at}`).rejects.toThrow('Unexpected tar link or metadata')
  }
  for (const at of NAME_PADDING_BYTES.concat(PREFIX_PADDING_BYTES)) {
    const edited = unpackEdited((tar) => {
      tar[at] = 1
      sealHeader(tar.subarray(0, BLOCK))
    })
    await expect(edited, `header byte ${at}`).rejects.toThrow('Nonzero tar name padding')
  }
  for (const at of [FIRST_PADDING, 2 * BLOCK - 1]) {
    const edited = unpackEdited((tar) => {
      tar[at] = 1
    })
    await expect(edited, `member padding byte ${at}`).rejects.toThrow('Nonzero tar padding')
  }
})

test('readPayloadArchive rejects a wrong checksum and a damaged or cut end', async () => {
  const damaged = unpackEdited((tar) => {
    tar[0] = tar[0]! + 1
  })
  await expect(damaged).rejects.toThrow('Invalid tar checksum')

  const lastByte = unpackEdited((tar) => {
    tar[tar.length - 1] = 1
  })
  await expect(lastByte).rejects.toThrow('Trailing payload tar data')

  const cut = unpackEdited((tar) => tar.subarray(0, tar.length - 1))
  await expect(cut).rejects.toThrow('Truncated payload tar')
})

test('fetchVerifiedCatalog rejects an altered catalog pin or altered payload', async () => {
  const fakePayload = new TextEncoder().encode('{"schema":"waffle-program-release/4"}')
  const fakeFetch = async () => new Response(fakePayload, { status: 200 })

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

test('program delivery URLs can change without changing image identity, but home settings require the release origin', async () => {
  const catalog = await fetchVerifiedCatalog()
  const mirrorBase = `https://mirror.example/v1/program-releases/${RELEASE_TAG}/`
  const mirror = { ...catalog, assetBase: mirrorBase }
  await expect(buildImage(mirror)).rejects.toThrow('Unexpected profile origin')

  const programs = SELECTED_FAMILIES.filter((name) => name !== BTOP)
  const primary = await buildImage(catalog, programs)
  const mirrored = await buildImage(mirror, programs)
  expect(mirrored.id).toBe(primary.id)
  const { url: primaryUrl, ...primaryStdlib } = primary.payloads[PYTHON_STDLIB_KEY]!
  const { url: mirroredUrl, ...mirroredStdlib } = mirrored.payloads[PYTHON_STDLIB_KEY]!
  expect(mirroredStdlib).toEqual(primaryStdlib)
  expect(mirroredUrl).not.toBe(primaryUrl)
  expect(mirroredUrl.startsWith(mirrorBase)).toBe(true)
  expect(mirrored.urls['ls']).not.toBe(primary.urls['ls'])
  expect(mirrored.urls['ls']?.startsWith(mirrorBase)).toBe(true)
})
