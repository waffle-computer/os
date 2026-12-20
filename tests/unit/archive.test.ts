import { expect, test } from 'bun:test'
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
  expect(new TextDecoder().decode(members.get('/Lib/os.py'))).toBe('name = "posix"\n')

  const tampered = new Uint8Array(compressed)
  tampered[tampered.length - 1] = (tampered[tampered.length - 1]! + 1) & 0xff
  await expect(
    readPayloadArchive(tampered, descriptor, new AbortController().signal),
  ).rejects.toThrow('Payload archive SHA-256 mismatch')

  const traversal = buildTar(VALID_ENTRIES.concat([['Lib/../escape.py', 'bad']]))
  await expect(
    readPayloadArchive(traversal.compressed, traversal.descriptor, new AbortController().signal),
  ).rejects.toThrow('Unsafe payload tar path')

  const aborted = new AbortController()
  aborted.abort(new Error('cancelled'))
  await expect(readPayloadArchive(compressed, descriptor, aborted.signal)).rejects.toThrow(
    'cancelled',
  )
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
