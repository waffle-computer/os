import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildImage } from '../../scripts/manifest'
import { buildPrivateImage } from '../../scripts/private-image'
import { fetchVerifiedCatalog, sha256Hex } from '../../scripts/release-pin'
import { PYTHON_LIBRARY } from '../../src/session/catalog'
import { dualFamilyImage, BLENDER_MOUNT, BLENDER_CONFIG_REL } from './fixtures/payloads'
import { receipt } from './fixtures/receipt'

const catalog = await fetchVerifiedCatalog()
const scratch = new Set<string>()

afterEach(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true })
  scratch.clear()
})

function inputs() {
  const dir = mkdtempSync(join(tmpdir(), 'waffle-image-'))
  scratch.add(dir)
  const wasm = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)
  const prepared = receipt({ sha256: sha256Hex(wasm), bytes: wasm.length })
  const {
    resources: { descriptor, compressed },
  } = dualFamilyImage({ id: '1' })
  const program = {
    id: 'model',
    path: '/usr/bin/model',
    wasm: 'local.wasm',
    receipt: 'receipt.json',
  }
  const archive = {
    name: 'resources',
    filename: 'local.tgz',
    mountPath: BLENDER_MOUNT,
    descriptor: {
      compressedBytes: descriptor.compressedBytes,
      compressedSha256: descriptor.sha256,
      tarBytes: descriptor.tarBytes,
      payloadCount: descriptor.payloadFiles,
      payloadBytes: descriptor.payloadBytes,
    },
  }
  const family = {
    name: 'model',
    programs: [program],
    payloads: [archive],
    requires: [{ family: 'python', payload: 'stdlib' }],
  }
  function build() {
    const file = join(dir, 'input.json')
    writeFileSync(file, JSON.stringify([family]))
    writeFileSync(join(dir, program.receipt), JSON.stringify(prepared))
    writeFileSync(join(dir, program.wasm), wasm)
    writeFileSync(join(dir, archive.filename), compressed)
    return buildPrivateImage(catalog, file)
  }
  return { build, prepared, program, family, archive, wasm, compressed }
}

test('private files use the image inventory and content URLs without exposing local inputs', async () => {
  const original = await buildImage(catalog)
  const fixture = inputs()
  const { image, assets } = await fixture.build()
  expect(image.id).not.toBe(original.id)
  expect(image.units.at(-1)).toMatchObject({
    name: 'model',
    onDemand: true,
    base: false,
    payloads: ['model/resources', 'python/stdlib'],
    receipt: fixture.prepared,
  })
  expect(image.urls.model).toBe('/assets/' + fixture.prepared.output.sha256 + '.wasm')
  const url = image.payloads['model/resources']!.url
  expect(url).toBe('/assets/' + sha256Hex(fixture.compressed) + '.tgz')
  expect(assets.size).toBe(2)
  expect(sha256Hex(assets.get(url)!)).toBe(sha256Hex(fixture.compressed))
  expect(sha256Hex(assets.get(image.urls.model!)!)).toBe(sha256Hex(fixture.wasm))
  expect(JSON.stringify(image)).not.toContain('local.')
  fixture.program.wasm = 'another.wasm'
  expect((await fixture.build()).image.id).toBe(image.id)
  expect(await buildImage(catalog)).toEqual(original)
}, 30000)

test('private inputs reject mismatched program bytes, receipts and archive metadata', async () => {
  const fixture = inputs()
  fixture.wasm.fill(0)
  await expect(fixture.build()).rejects.toThrow('sha256 mismatch')
  const malformed = inputs()
  Object.assign(malformed.prepared, { revision: -1 })
  await expect(malformed.build()).rejects.toThrow('revision')
  const redirected = inputs()
  Object.assign(redirected.prepared, { copies: ['https://example.org/other'] })
  await expect(redirected.build()).rejects.toThrow('unexpected addresses')
  const corrupt = inputs()
  corrupt.compressed.fill(0)
  await expect(corrupt.build()).rejects.toThrow('sha256 mismatch')
  const totals = inputs()
  totals.archive.descriptor.payloadCount++
  await expect(totals.build()).rejects.toThrow('Payload totals differ')
}, 30000)

test('private inputs cannot replace a release family, command or payload dependency', async () => {
  const conflict = inputs()
  conflict.family.name = 'bash'
  await expect(conflict.build()).rejects.toThrow('Duplicate family')
  const command = inputs()
  command.program.path = '/bin/bash'
  await expect(command.build()).rejects.toThrow('Invalid or conflicting image paths')
  const missing = inputs()
  missing.family.requires[0]!.payload = 'unknown'
  await expect(missing.build()).rejects.toThrow('undeclared payload')
})

test('the build rejects archive members that collide with commands or another payload', async () => {
  const command = inputs()
  command.archive.mountPath = '/usr/bin'
  command.program.path = '/usr/bin/' + BLENDER_CONFIG_REL
  await expect(command.build()).rejects.toThrow('conflicting image paths')
  const stock = inputs()
  stock.program.path = PYTHON_LIBRARY + 'os.py'
  await expect(stock.build()).rejects.toThrow('conflicting image paths')
  const duplicate = inputs()
  duplicate.family.payloads.push({ ...duplicate.archive, name: 'duplicate' })
  await expect(duplicate.build()).rejects.toThrow('conflicting image paths')
}, 30000)
