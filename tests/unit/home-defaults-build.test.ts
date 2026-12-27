import { expect, test } from 'bun:test'
import { gunzipSync, gzipSync } from 'node:zlib'
import { createDeterministicTarGz } from '@waffle-os/runtime/tooling'
import { PYTHON_STDLIB_KEY } from '../../src/session/catalog.ts'
import { buildImage } from '../../scripts/manifest.ts'
import {
  GZIP_MEDIA_TYPE,
  HOST_INTERFACE,
  RELEASE_BASE,
  RELEASE_SCHEMA,
  RELEASE_TAG,
  sha256Hex,
  type CatalogFamily,
  type ProgramReleaseCatalog,
} from '../../scripts/release-pin.ts'

const PATH = '.config/btop/btop.conf'
const TEXT = `shown_boxes = "cpu proc"
proc_mem_bytes = True
show_disks = False
show_cpu_freq = False
`
const MEMBER = { path: PATH, bytes: Buffer.from(TEXT), mode: 0o644 }
const ARCHIVE = createDeterministicTarGz([MEMBER])
const SELECTION = ['python', 'btop']
const TARBALL = 'btop-home-defaults.tgz'

function executable(id: string) {
  const output = { bytes: id.length, sha256: sha256Hex(id) }
  const prepared = {
    revision: 8,
    output,
    source: output,
    profile: 'ordinary' as const,
    fork: null,
    functions: [],
  }
  const wasm = `${id}.wasm`
  const program = {
    id,
    path: `/usr/bin/${id}`,
    target: 'wasm32-wasip1-threads',
    aliases: ['/bin/' + id],
    wasm,
    copies: [],
    prepared,
  }
  const artifact = { filename: wasm, mediaType: 'application/wasm', ...output }
  return { program, artifact }
}

function archive(name: string, filename: string, mountPath: string, bytes: Uint8Array) {
  const artifact = {
    filename,
    mediaType: GZIP_MEDIA_TYPE,
    bytes: bytes.length,
    sha256: sha256Hex(bytes),
  }
  const descriptor = {
    compressedBytes: artifact.bytes,
    compressedSha256: artifact.sha256,
    tarBytes: 2048,
    payloadCount: 1,
    payloadBytes: 88,
  }
  const payload = { name, filename, mountPath, descriptor }
  return { payload, artifact }
}

const python = executable('python')
const stdlib = archive('stdlib', 'python-stdlib.tgz', '/', Buffer.from('stdlib'))
const PYTHON: CatalogFamily = {
  name: 'python',
  programs: [python.program],
  artifacts: [python.artifact, stdlib.artifact],
  payloads: [stdlib.payload],
  requires: [],
}

function fixture(bytes = ARCHIVE) {
  const { program, artifact: wasm } = executable('btop')
  const { payload, artifact } = archive('home-defaults', TARBALL, '/etc/skel', bytes)
  const btop = {
    name: 'btop',
    programs: [program],
    payloads: [payload],
    artifacts: [wasm, artifact],
    requires: [],
  }
  const families: CatalogFamily[] = [PYTHON, btop]
  const catalog = {
    schema: RELEASE_SCHEMA,
    tag: RELEASE_TAG,
    assetBase: RELEASE_BASE,
    runtime: {
      name: '@waffle-os/runtime',
      version: '0.0.205',
      url: '',
      bytes: 0,
      sha256: '',
      waffleHostInterface: HOST_INTERFACE,
    },
    baseFamilies: [],
    families,
  } satisfies ProgramReleaseCatalog
  const requests: string[] = []
  const build = (response = bytes, selection = SELECTION) =>
    buildImage(catalog, selection, async (url, init) => {
      expect(init.redirect).toBe('error')
      requests.push(url)
      return new Response(new Uint8Array(response))
    })
  return {
    build,
    catalog,
    requests,
    btop,
    program,
    payload,
    artifact,
    descriptor: payload.descriptor,
  }
}

test('an unselected family supplies no settings and makes no profile request', async () => {
  const { catalog } = fixture()
  const image = await buildImage(catalog, [PYTHON.name], async () => {
    throw new Error('Unexpected profile request')
  })
  expect(image.homeDefault).toBeUndefined()
  expect(image.urls['btop']).toBeUndefined()
})

test('only approved text enters the page and stays outside image identity and downloads', async () => {
  const { build, requests, program } = fixture()
  const { homeDefault, id, urls, payloads, ...rest } = await build()
  const payloadContent = Object.fromEntries(
    Object.entries(payloads).map(([key, { url: _url, ...descriptor }]) => [key, descriptor]),
  )
  const units = rest.units.map(({ receipt: { copies, ...receipt }, ...unit }) => {
    expect(copies).toEqual([])
    return { ...unit, receipt }
  })
  const layout = { ...rest, units, payloads: payloadContent }
  expect(requests).toEqual([RELEASE_BASE + TARBALL])
  expect(homeDefault).toEqual({ path: PATH, text: TEXT })
  expect(id).toBe(sha256Hex(JSON.stringify(layout)))
  expect(JSON.stringify(layout)).not.toContain(PATH)
  expect(layout.units.find((unit) => unit.name === 'btop')?.receipt).toEqual(program.prepared)
  expect(payloads[PYTHON_STDLIB_KEY]?.url).toBe(RELEASE_BASE + stdlib.artifact.filename)
  expect(urls).toEqual({
    python: RELEASE_BASE + python.program.wasm,
    btop: RELEASE_BASE + program.wasm,
  })
})

type Fixture = ReturnType<typeof fixture>
const invalid: [string, (input: Fixture) => void][] = [
  ['duplicate family', ({ btop, catalog }) => catalog.families.push(btop)],
  ['conflicting target', ({ program }) => program.aliases.push(python.program.path)],
  ['fixed directory', ({ program }) => program.aliases.push('/usr/bin')],
  ['parent is a file', ({ program }) => program.aliases.push('/usr/bin/btop/child')],
  ['parent is an alias', ({ program }) => program.aliases.push('/bin/python/child')],
  ['trailing slash', ({ program }) => program.aliases.push('/bin/other/')],
  ['NUL', ({ program }) => program.aliases.push('/bin/a\0b')],
  ['home target', ({ program }) => program.aliases.push('/home/user/' + PATH)],
  ['indirect home target', ({ program }) => program.aliases.push('/bin/../home/user/' + PATH)],
  [
    'executable name',
    ({ program, btop }) => {
      program.wasm = 'other.wasm'
      btop.artifacts[0]!.filename = program.wasm
    },
  ],
  [
    'program',
    ({ program }) => {
      program.id = 'other'
    },
  ],
  ['extra program', ({ btop, program }) => btop.programs.push(program)],
  ['missing payload', ({ btop }) => btop.payloads.pop()],
  ['duplicate payload', ({ btop, payload }) => btop.payloads.push(payload)],
  [
    'reused payload filename',
    ({ btop, payload }) => btop.payloads.push({ ...payload, name: 'other' }),
  ],
  [
    'extra payload',
    ({ btop, payload }) => btop.payloads.push({ ...payload, filename: 'other.tgz', name: 'other' }),
  ],
  ['duplicate artifact', ({ btop, artifact }) => btop.artifacts.push(artifact)],
  [
    'cross-family artifact',
    ({ catalog, artifact }) =>
      catalog.families.push({
        name: 'other',
        programs: [],
        artifacts: [artifact],
        payloads: [],
        requires: [],
      }),
  ],
  ['missing artifact', ({ btop }) => btop.artifacts.pop()],
  [
    'origin',
    ({ catalog }) => {
      catalog.assetBase = 'https://example.org/'
    },
  ],
  [
    'name',
    ({ payload }) => {
      payload.name = 'other'
    },
  ],
  [
    'filename',
    ({ payload, artifact }) => {
      payload.filename = artifact.filename = 'other.tgz'
    },
  ],
  [
    'base',
    ({ payload }) => {
      payload.mountPath = '/home/user'
    },
  ],
  [
    'media type',
    ({ artifact }) => {
      artifact.mediaType = 'text/plain'
    },
  ],
  [
    'size binding',
    ({ artifact }) => {
      artifact.bytes++
    },
  ],
  [
    'digest binding',
    ({ artifact }) => {
      artifact.sha256 = '0'.repeat(64)
    },
  ],
  [
    'oversized descriptor',
    ({ descriptor }) => {
      descriptor.tarBytes++
    },
  ],
  [
    'payload count',
    ({ descriptor }) => {
      descriptor.payloadCount++
    },
  ],
  [
    'payload size',
    ({ descriptor }) => {
      descriptor.payloadBytes++
    },
  ],
]

for (const [reason, mutate] of invalid) {
  test(`rejects invalid catalog data before any request (${reason})`, async () => {
    const input = fixture()
    mutate(input)
    await expect(input.build()).rejects.toThrow()
    expect(input.requests).toEqual([])
  })
}

test('duplicate selections cannot publish two copies to the same target', async () => {
  const { build, requests } = fixture()
  await expect(build(ARCHIVE, SELECTION.concat('btop'))).rejects.toThrow(
    'Duplicate selected family',
  )
  expect(requests).toEqual([])
})

test('other families cannot opt in to /etc/skel home defaults by declaring the payload', async () => {
  const { build, btop, payload, artifact, requests } = fixture()
  btop.name = 'other'
  payload.filename = 'other-home-defaults.tgz'
  artifact.filename = 'other-home-defaults.tgz'
  await expect(build(ARCHIVE, ['python', 'other'])).rejects.toThrow('unsupported /etc/skel payload')
  expect(requests).toEqual([])
})

test('compressed digest, upper bound and exact length are checked before expansion', async () => {
  const { build, descriptor, artifact } = fixture()
  await expect(build(Buffer.alloc(ARCHIVE.length))).rejects.toThrow('SHA-256 mismatch')
  await expect(build(Buffer.alloc(ARCHIVE.length + 1))).rejects.toThrow('exceeded')
  descriptor.compressedBytes++
  artifact.bytes++
  await expect(build()).rejects.toThrow('Unexpected compressed size')
})

test('zlib limits actual expansion even for concatenated streams and extra members', async () => {
  const extra = createDeterministicTarGz([MEMBER, { ...MEMBER, path: 'extra.conf' }])
  const appended = Buffer.concat([ARCHIVE, gzipSync(Buffer.alloc(1))])
  for (const bytes of [extra, appended, gzipSync(Buffer.alloc(2049))]) {
    await expect(fixture(bytes).build()).rejects.toThrow(RangeError)
  }
  const oversized = fixture(extra)
  oversized.descriptor.tarBytes = gunzipSync(extra).length
  await expect(oversized.build()).rejects.toThrow('Unexpected tar size')
  expect(oversized.requests).toEqual([])
  await expect(fixture(gzipSync(Buffer.alloc(2047))).build()).rejects.toThrow(
    'Unexpected expanded size',
  )
})

test('strict framing, regular-file type and exact member path are required', async () => {
  const badTar = gunzipSync(ARCHIVE)
  badTar[badTar.length - 1] = 1
  await expect(fixture(gzipSync(badTar)).build()).rejects.toThrow('non-zero trailing data')
  const link = createDeterministicTarGz([{ ...MEMBER, linkname: 'target' }])
  const padded = Buffer.alloc(2048)
  gunzipSync(link).copy(padded)
  await expect(fixture(gzipSync(padded)).build()).rejects.toThrow('non-regular')
  const other = createDeterministicTarGz([{ ...MEMBER, path: '.profile' }])
  await expect(fixture(other).build()).rejects.toThrow('Missing')
})

test('even a release-approved archive must contain the OS-approved UTF-8 profile', async () => {
  const withText = (bytes: Buffer) =>
    fixture(createDeterministicTarGz([{ ...MEMBER, bytes }])).build()
  await expect(withText(Buffer.from(TEXT.trim()))).rejects.toThrow('Unexpected profile size')
  await expect(withText(Buffer.alloc(88, 255))).rejects.toThrow(TypeError)
  await expect(withText(Buffer.from('\uFEFF' + TEXT.slice(3)))).rejects.toThrow('round-trip')
  await expect(withText(Buffer.from(TEXT.replace('True', 'true')))).rejects.toThrow(
    'Unapproved profile',
  )
})
