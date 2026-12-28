import { expect, test } from 'bun:test'
import { buildImage } from '../../scripts/manifest'
import {
  GZIP_MEDIA_TYPE,
  HOST_INTERFACE,
  RELEASE_BASE,
  RELEASE_SCHEMA,
  RELEASE_TAG,
  sha256Hex,
  WASM_MEDIA_TYPE,
  type CatalogRequirement,
  type ProgramReleaseCatalog,
} from '../../scripts/release-pin'
import { readPayloadArchive } from '../../src/session/archive'
import {
  FASTFETCH,
  FASTFETCH_CONFIG_KEY,
  FASTFETCH_CONFIG_MOUNT,
  FASTFETCH_CONFIG_PATH,
  FASTFETCH_PROGRAM_PATH,
  isSafeImagePath,
  Mode,
  ROOT_MOUNT,
  validImageMountPath,
  validImagePaths,
  type PayloadDescriptor,
} from '../../src/session/catalog'
import { fetchPayload } from '../../src/session/download'
import { buildRawTarEntry, buildTar } from './fixtures/python-archive'
import { receipt } from './fixtures/receipt'

const signal = new AbortController().signal
const options = { family: FASTFETCH, name: 'config', mountPath: FASTFETCH_CONFIG_MOUNT }
const member = 'config.jsonc'
const expected = {
  bytes: 6112,
  sha256: 'fa5c0c70bbe0b4a1ccafc08e7ca993757efc2c8968e79c4968808578b8ad2e4b',
}

function executable(id: string) {
  const wasm = id + '.wasm'
  const output = { bytes: id.length, sha256: sha256Hex(id) }
  const program = {
    id,
    path: '/usr/bin/' + id,
    target: 'wasm32-wasip1',
    aliases: [] as string[],
    copies: [],
    wasm,
    prepared: receipt(output),
  }
  return { program, artifact: { filename: wasm, mediaType: WASM_MEDIA_TYPE, ...output } }
}

function fixture() {
  const { program, artifact: wasm } = executable(FASTFETCH)
  const text = 'x'.repeat(expected.bytes)
  const { compressed, descriptor: tar } = buildTar([[member, text]], options)
  const artifact = {
    filename: 'fastfetch-config.tgz',
    mediaType: GZIP_MEDIA_TYPE,
    bytes: tar.compressedBytes,
    sha256: tar.sha256,
  }
  const descriptor = {
    compressedBytes: artifact.bytes,
    compressedSha256: artifact.sha256,
    tarBytes: tar.tarBytes,
    payloadCount: tar.payloadFiles,
    payloadBytes: tar.payloadBytes,
    // The release cannot supply its own approval for the substituted bytes.
    approvedMember: { bytes: text.length, sha256: sha256Hex(text) },
  }
  const payload = {
    name: options.name,
    filename: artifact.filename,
    mountPath: options.mountPath,
    descriptor,
  }
  const family = {
    name: FASTFETCH,
    programs: [program],
    artifacts: [wasm, artifact],
    payloads: [payload],
    requires: [] as CatalogRequirement[],
  }
  const other = executable('other')
  const consumer = {
    name: other.program.id,
    programs: [other.program],
    artifacts: [other.artifact],
    payloads: [] as (typeof payload)[],
    requires: [] as CatalogRequirement[],
  }
  const catalog = {
    schema: RELEASE_SCHEMA,
    tag: RELEASE_TAG,
    assetBase: RELEASE_BASE,
    runtime: {
      name: '@waffle-os/runtime',
      version: '0.0.1',
      url: '',
      bytes: 0,
      sha256: '',
      waffleHostInterface: HOST_INTERFACE,
    },
    baseFamilies: [],
    families: [family, consumer],
  } satisfies ProgramReleaseCatalog
  return {
    catalog,
    family,
    consumer,
    program,
    wasm,
    other,
    artifact,
    payload,
    descriptor,
    compressed,
  }
}

test('only the selected program carries the OS approval in its image identity', async () => {
  const { catalog, consumer, compressed } = fixture()
  const noFetch = async () => {
    throw new Error('Unexpected build-time download')
  }
  const plain = await buildImage(catalog, [consumer.name], noFetch)
  const alone = await buildImage({ ...catalog, families: [consumer] }, [consumer.name], noFetch)
  expect(plain).toEqual(alone)
  expect(JSON.stringify(plain)).not.toContain(FASTFETCH)

  const { id, urls, payloads, ...content } = await buildImage(catalog, [FASTFETCH], noFetch)
  expect(urls[FASTFETCH]).toBe(RELEASE_BASE + 'fastfetch.wasm')
  expect(content.units).toHaveLength(1)
  expect(content.units[0]!.payloads).toEqual([FASTFETCH_CONFIG_KEY])
  const descriptor = payloads[FASTFETCH_CONFIG_KEY]!
  const { url, ...identity } = descriptor
  expect(url).toBe(RELEASE_BASE + 'fastfetch-config.tgz')
  expect(identity.approvedMember).toEqual(expected)
  const layout = { ...content, payloads: { [FASTFETCH_CONFIG_KEY]: identity } }
  expect(id).toBe(
    sha256Hex(JSON.stringify(layout, (key, value) => (key === 'copies' ? undefined : value))),
  )
  await expect(readPayloadArchive(compressed, descriptor, signal)).rejects.toThrow('Unapproved')
})

type Fixture = ReturnType<typeof fixture>
const invalid: [string, (value: Fixture) => void][] = [
  ['missing program', ({ family }) => family.programs.pop()],
  ['extra program', ({ family, program }) => family.programs.push(program)],
  ['renamed program', ({ program }) => Object.assign(program, { id: 'renamed' })],
  ['alias', ({ program }) => program.aliases.push('/bin/fastfetch')],
  ['wrong target', ({ program }) => Object.assign(program, { target: 'wasm32-wasip1-threads' })],
  ['wrong program path', ({ program }) => Object.assign(program, { path: '/bin/fastfetch' })],
  [
    'wrong binary',
    ({ program, wasm }) => {
      program.wasm = wasm.filename = 'different.wasm'
    },
  ],
  ['missing payload', ({ family }) => family.payloads.pop()],
  [
    'extra payload',
    ({ family, payload, artifact }) => {
      const filename = 'fastfetch-extra.tgz'
      family.payloads.push({ ...payload, name: 'extra', filename, mountPath: '/usr/share/extra' })
      family.artifacts.push({ ...artifact, filename })
    },
  ],
  [
    'wrong payload name',
    ({ payload, artifact }) => {
      payload.name = 'other'
      payload.filename = artifact.filename = 'fastfetch-other.tgz'
    },
  ],
  ['root mount', ({ payload }) => Object.assign(payload, { mountPath: ROOT_MOUNT })],
  ['other image mount', ({ payload }) => Object.assign(payload, { mountPath: '/usr/share/other' })],
  ['other etc mount', ({ payload }) => Object.assign(payload, { mountPath: '/etc/xdg' })],
  ['extra file', ({ descriptor }) => descriptor.payloadCount++],
  ['wrong member size', ({ descriptor }) => descriptor.payloadBytes--],
  [
    'wrong tar size',
    ({ descriptor }) => {
      descriptor.tarBytes += 512
    },
  ],
  [
    'wrong archive digest',
    ({ artifact }) => {
      artifact.sha256 = '0'.repeat(64)
    },
  ],
  [
    'other consumer',
    ({ consumer }) => consumer.requires.push({ family: FASTFETCH, payload: options.name }),
  ],
  [
    'other provider',
    ({ family, consumer, payload, artifact }) => {
      const filename = 'other-config.tgz'
      consumer.payloads.push({ ...payload, filename, mountPath: '/usr/share/other' })
      consumer.artifacts.push({ ...artifact, filename })
      family.requires.push({ family: consumer.name, payload: options.name })
    },
  ],
]

for (const [label, change] of invalid) {
  test('Fastfetch admission refuses ' + label, async () => {
    const input = fixture()
    change(input)
    await expect(buildImage(input.catalog, [FASTFETCH, input.consumer.name])).rejects.toThrow()
  })
}

test('another family cannot claim the program name, path, alias or config mount', async () => {
  const cases: ((input: Fixture) => void)[] = [
    ({ other }) => Object.assign(other.program, { id: FASTFETCH }),
    ({ other }) => Object.assign(other.program, { path: FASTFETCH_PROGRAM_PATH }),
    ({ other }) => other.program.aliases.push(FASTFETCH_PROGRAM_PATH),
    ({ consumer, payload, artifact }) => {
      const filename = 'other-config.tgz'
      consumer.payloads.push({ ...payload, filename })
      consumer.artifacts.push({ ...artifact, filename })
    },
  ]
  for (const change of cases) {
    const input = fixture()
    change(input)
    await expect(buildImage(input.catalog, [input.consumer.name])).rejects.toThrow()
  }
})

const text = 'approved test member'
const approvedMember = { bytes: text.length, sha256: sha256Hex(text) }

test('the verified member becomes one data record with its own digest', async () => {
  const { descriptor } = buildTar([[member, text]], options)
  const hydrated = await fetchPayload({ ...descriptor, approvedMember }, signal)
  expect(hydrated.sha256).toBe(descriptor.sha256)
  expect(hydrated.files).toEqual([
    {
      path: FASTFETCH_CONFIG_PATH,
      mode: Mode.Data,
      payload: FASTFETCH_CONFIG_KEY,
      ...approvedMember,
    },
  ])
  expect(hydrated.members?.get(FASTFETCH_CONFIG_PATH)).toEqual(new TextEncoder().encode(text))
})

test('only the one approved regular member can enter the image', async () => {
  const { compressed, descriptor } = buildTar([[member, text]], options)
  const valid = { ...descriptor, approvedMember }
  const invalidDescriptors: PayloadDescriptor[] = [
    descriptor,
    { ...valid, approvedMember: { ...approvedMember, bytes: text.length + 1 } },
    { ...valid, approvedMember: { ...approvedMember, sha256: 'invalid' } },
    { ...valid, mountPath: ROOT_MOUNT },
    { ...valid, mountPath: '/usr/share/other' },
    { ...valid, name: 'other' },
    { ...valid, family: 'other', key: 'other/config' },
    { ...valid, family: 'other', key: 'other/config', mountPath: '/usr/share/other' },
  ]
  for (const invalid of invalidDescriptors) {
    await expect(readPayloadArchive(compressed, invalid, signal)).rejects.toThrow()
  }
  const archives = [
    buildTar([['other.jsonc', text]], options),
    buildTar([['../config.jsonc', text]], options),
    buildTar([['folder/config.jsonc', text]], options),
    buildTar(
      [
        [member, text],
        ['other', 'x'],
      ],
      options,
    ),
    buildRawTarEntry(member, text, '2', options),
    buildRawTarEntry(member, text, 'x', options),
  ]
  for (const archive of archives) {
    const entry = { ...archive.descriptor, approvedMember }
    await expect(readPayloadArchive(archive.compressed, entry, signal)).rejects.toThrow()
  }
})

test('root-mounted archives cannot bypass the config mount', async () => {
  const root = { family: 'other', name: 'config', mountPath: ROOT_MOUNT }
  for (const path of [FASTFETCH_CONFIG_PATH, '/etc/passwd']) {
    const { compressed, descriptor } = buildTar([[path.slice(1), text]], root)
    await expect(readPayloadArchive(compressed, descriptor, signal)).rejects.toThrow('Unsafe')
    const malformed = Object.assign(descriptor, { family: [FASTFETCH], key: FASTFETCH_CONFIG_KEY })
    await expect(readPayloadArchive(compressed, malformed, signal)).rejects.toThrow(
      'Invalid payload identity',
    )
  }
})

test('older profile records remain readable only at the reserved path and mode', () => {
  const file = {
    path: FASTFETCH_CONFIG_PATH,
    mode: Mode.Data,
    payload: FASTFETCH_CONFIG_KEY,
    ...approvedMember,
  }
  expect(validImageMountPath(FASTFETCH_CONFIG_MOUNT)).toBe(false)
  expect(isSafeImagePath(file.path)).toBe(false)
  expect(validImagePaths([file], [])).toBe(true)
  expect(validImagePaths([file, file], [])).toBe(false)
  expect(validImagePaths([{ ...file, path: '/usr/share/other' }], [])).toBe(false)
  expect(validImagePaths([{ ...file, path: '/etc/xdg/fastfetch/other' }], [])).toBe(false)
  expect(validImagePaths([{ ...file, payload: 'other/config' }], [])).toBe(false)
  expect(validImagePaths([{ ...file, mode: Mode.Executable }], [])).toBe(false)
  const program = { ...approvedMember, mode: Mode.Executable, path: FASTFETCH_PROGRAM_PATH }
  expect(validImagePaths([program], [{ path: file.path, target: program.path }])).toBe(false)
  expect(validImagePaths([file], [{ path: '/bin/other', target: file.path }])).toBe(false)
})
