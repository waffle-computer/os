import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { createRuntime, type PreparedReceipt } from '@waffle-os/runtime'
import { readPayloadArchive } from '../src/session/archive.ts'
import { BASE, PAYLOAD_NAME_PATTERN, type Image } from '../src/session/catalog.ts'
import { buildImage, type ImageProgram, type PrivateFamily } from './manifest.ts'
import { sha256Hex, type CatalogPayload, type ProgramReleaseCatalog } from './release-pin.ts'

interface LocalProgram {
  readonly id: string
  readonly path: string
  readonly wasm: string
  readonly receipt: string
}

interface LocalFamily extends Pick<PrivateFamily, 'name' | 'payloads' | 'requires'> {
  readonly programs: readonly LocalProgram[]
}

type Assets = Map<string, Uint8Array<ArrayBuffer>>

function nameOf(value: string) {
  assert(
    typeof value === 'string' && PAYLOAD_NAME_PATTERN.test(value) && value !== BASE,
    'Invalid private program or family name',
  )
  return value
}

function programFile(dir: string, assets: Assets, program: LocalProgram): ImageProgram {
  const id = nameOf(program.id)
  const prepared = JSON.parse(
    readFileSync(resolve(dir, program.receipt), 'utf8'),
  ) as PreparedReceipt
  assert(!Object.hasOwn(prepared, 'copies'), id + ': unexpected addresses in receipt')
  const bytes = readFileSync(resolve(dir, program.wasm))
  assert.equal(bytes.length, prepared.output.bytes, id + ': byte mismatch')
  assert.equal(sha256Hex(bytes), prepared.output.sha256, id + ': sha256 mismatch')
  const url = '/assets/' + prepared.output.sha256 + '.wasm'
  assets.set(url, bytes)
  return { id, path: program.path, prepared, aliases: [], url }
}

function archiveFile(dir: string, assets: Assets, payload: CatalogPayload): CatalogPayload {
  const { name, mountPath, descriptor } = payload
  assert(
    typeof name === 'string' && PAYLOAD_NAME_PATTERN.test(name),
    'Invalid private payload name',
  )
  const bytes = readFileSync(resolve(dir, payload.filename))
  assert.equal(sha256Hex(bytes), descriptor.compressedSha256, name + ': sha256 mismatch')
  const filename = '/assets/' + descriptor.compressedSha256 + '.tgz'
  assets.set(filename, bytes)
  return { name, mountPath, descriptor, filename }
}

async function verifyInputs(image: Image, assets: Assets) {
  // The runtime owns receipt validation, including conflicts with the pinned release.
  await createRuntime({ preparedReceipts: image.units.map((unit) => unit.receipt) }).dispose()
  for (const descriptor of Object.values(image.payloads)) {
    const bytes = assets.get(descriptor.url)
    if (bytes) await readPayloadArchive(bytes, descriptor, new AbortController().signal)
  }
}

export async function buildPrivateImage(catalog: ProgramReleaseCatalog, file: string) {
  const dir = dirname(file)
  const input = JSON.parse(readFileSync(file, 'utf8')) as readonly LocalFamily[]
  assert(Array.isArray(input) && input.length, 'Expected private program families')
  const assets: Assets = new Map()
  const families = input.map((family: LocalFamily): PrivateFamily => {
    assert(Array.isArray(family.programs) && family.programs.length, 'Expected private programs')
    return {
      name: nameOf(family.name),
      onDemand: true,
      programs: family.programs.map((program) => programFile(dir, assets, program)),
      payloads: family.payloads.map((payload) => archiveFile(dir, assets, payload)),
      requires: family.requires,
    }
  })
  const image = await buildImage(catalog, undefined, undefined, families)
  await verifyInputs(image, assets)
  return { image, assets }
}
