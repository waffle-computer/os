import { expect, test } from 'bun:test'
import { buildImage } from '../../scripts/manifest'
import {
  HOST_INTERFACE,
  RELEASE_BASE,
  RELEASE_SCHEMA,
  RELEASE_TAG,
  WASM_MEDIA_TYPE,
  type ProgramReleaseCatalog,
} from '../../scripts/release-pin'

const copies = ['bash.fork.wasm', 'bash.fork-rest.wasm']
function catalog() {
  const output = { bytes: 42, sha256: 'a'.repeat(64) }
  const program = {
    id: 'bash',
    path: '/usr/bin/bash',
    target: 'wasm32-wasip1',
    aliases: ['/bin/bash'],
    wasm: 'bash.wasm',
    copies: copies.map((wasm) => ({ wasm })),
    prepared: {
      revision: 8,
      source: output,
      output,
      profile: 'ordinary',
      fork: 'continuation',
      functions: [],
    },
  } as const
  const main: string[] = [program.wasm]
  const family = {
    name: 'bash',
    programs: [program],
    artifacts: main.concat(copies).map((filename) => ({
      filename,
      mediaType: WASM_MEDIA_TYPE,
      ...output,
    })),
    payloads: [],
    requires: [],
  }
  const release: ProgramReleaseCatalog = {
    schema: RELEASE_SCHEMA,
    tag: RELEASE_TAG,
    assetBase: RELEASE_BASE,
    runtime: {
      name: '@waffle-os/runtime',
      version: '0.0.212',
      waffleHostInterface: HOST_INTERFACE,
      url: '',
      ...output,
    },
    baseFamilies: [],
    families: [family],
  }
  return { release, family, program }
}

test('fork files follow the program origin without changing the installed image', async () => {
  const { release } = catalog()
  const mirror = 'https://mirror.example/programs/'
  const image = await buildImage(release, ['bash'])
  const other = await buildImage({ ...release, assetBase: mirror }, ['bash'])
  expect(image.units[0]!.receipt.copies).toEqual(copies.map((name) => RELEASE_BASE + name))
  expect(other.units[0]!.receipt.copies).toEqual(copies.map((name) => mirror + name))
  expect(other.id).toBe(image.id)
})

test('only ordered files declared by the family can supply fork copies', async () => {
  const { program, release, family } = catalog()
  program.copies.reverse()
  await expect(buildImage(release, ['bash'])).rejects.toThrow('unexpected fork file')
  program.copies.reverse()
  family.artifacts.pop()
  await expect(buildImage(release, ['bash'])).rejects.toThrow('missing artifact')
  Object.assign(program.prepared, { copies: ['https://other.example/fork.wasm'] })
  await expect(buildImage(release, ['bash'])).rejects.toThrow('unexpected addresses')
})

test('schema 6 requires an explicit list even for self-contained programs', async () => {
  const { program, release } = catalog()
  program.copies.length = 0
  const image = await buildImage(release, ['bash'])
  expect(image.units[0]!.receipt.copies).toEqual([])
  Reflect.deleteProperty(program, 'copies')
  await expect(buildImage(release, ['bash'])).rejects.toThrow('invalid copies')
})
