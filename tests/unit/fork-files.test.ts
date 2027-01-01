import { expect, test } from 'bun:test'
import { buildImage } from '../../scripts/manifest'
import {
  fetchVerifiedCatalog,
  HOST_INTERFACE,
  RELEASE_BASE,
  RELEASE_SCHEMA,
  RELEASE_TAG,
  sha256Hex,
  type CatalogFamily,
  type ReleaseFetch,
} from '../../scripts/release-pin'
import { catalogProgram, catalogWasm } from './fixtures/catalog-program'

const COPIES = ['bash.fork.wasm', 'bash.fork-rest.wasm']
const SELECTION = ['bash']
const bodyOf = (filename: string) => `bytes of ${filename}`
const outputOf = (filename: string) => ({
  bytes: bodyOf(filename).length,
  sha256: sha256Hex(bodyOf(filename)),
})

function catalog() {
  const { program: plain, artifacts } = catalogProgram('bash', outputOf('bash.wasm'))
  const files = COPIES.map((name) => catalogWasm(name, outputOf(name)))
  const program = {
    ...plain,
    copies: files.map(({ file }) => file),
    prepared: { ...plain.prepared, fork: 'continuation' as const },
  }
  const family = {
    name: 'bash',
    programs: [program],
    artifacts: artifacts.concat(files.flatMap((copy) => copy.artifacts)),
    payloads: [],
    requires: [],
  } satisfies CatalogFamily
  const release = {
    schema: RELEASE_SCHEMA as string,
    tag: RELEASE_TAG,
    assetBase: RELEASE_BASE,
    runtime: {
      name: '@waffle-os/runtime',
      version: '0.0.212',
      waffleHostInterface: HOST_INTERFACE,
      url: '',
      bytes: 0,
      sha256: '',
    },
    baseFamilies: [],
    shellFamilies: [],
    families: [family],
  }
  return { release, family, program }
}

/** Serves a catalog and its WebAssembly files on loopback, in place of the release's origin. */
function serveRelease(release: ReturnType<typeof catalog>['release']) {
  const body = JSON.stringify(release)
  const names = new Set(
    release.families.flatMap((family) => family.artifacts.map(({ filename }) => filename)),
  )
  const base = new URL(RELEASE_BASE).pathname
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(request) {
      const name = new URL(request.url).pathname.slice(base.length)
      if (name === 'catalog.json') return new Response(body)
      if (!names.has(name)) return new Response(null, { status: 404 })
      return new Response(bodyOf(name))
    },
  })
  const request: ReleaseFetch = (url, init) =>
    fetch(url.replace(new URL(RELEASE_BASE).origin, server.url.origin), init)
  return { server, request, options: { sha256: sha256Hex(body), fetchImpl: request } }
}

test('a served release gives every program and fork file by its own digest', async () => {
  const { release } = catalog()
  const { server, request, options } = serveRelease(release)
  try {
    const image = await buildImage(await fetchVerifiedCatalog(options), SELECTION, request)
    const [bash] = image.units
    const urls = [image.urls['bash']!].concat(bash!.receipt.copies!)
    expect(urls).toEqual(['bash.wasm'].concat(COPIES).map((name) => RELEASE_BASE + name))
    const digests = await Promise.all(
      urls.map(async (url) => sha256Hex(await (await request(url, {})).bytes())),
    )
    expect(digests).toEqual(['bash.wasm'].concat(COPIES).map((name) => outputOf(name).sha256))
    expect(bash!.file).toMatchObject(outputOf('bash.wasm'))
  } finally {
    await server.stop(true)
  }
})

test('a served catalog of another schema or with other bytes is refused', async () => {
  const { release } = catalog()
  // The last one without the shell group.
  release.schema = 'waffle-program-release/6'
  const { server, options } = serveRelease(release)
  try {
    await expect(fetchVerifiedCatalog(options)).rejects.toThrow('Unexpected catalog schema')
    const other = { ...options, sha256: '0'.repeat(64) }
    await expect(fetchVerifiedCatalog(other)).rejects.toThrow('SHA-256 mismatch')
  } finally {
    await server.stop(true)
  }
})

test('fork files follow the program origin without changing the installed image', async () => {
  const { release } = catalog()
  const mirror = 'https://mirror.example/programs/'
  const image = await buildImage(release, SELECTION)
  const other = await buildImage({ ...release, assetBase: mirror }, SELECTION)
  expect(image.units[0]!.receipt.copies).toEqual(COPIES.map((name) => RELEASE_BASE + name))
  expect(other.units[0]!.receipt.copies).toEqual(COPIES.map((name) => mirror + name))
  expect(other.id).toBe(image.id)
})

type Fixture = ReturnType<typeof catalog>
const invalid: [string, string, (input: Fixture) => void][] = [
  [
    'files in the wrong order',
    'unexpected file record',
    ({ program }) => program.copies.push(program.copies.shift()!),
  ],
  [
    'a file record without its compressed names',
    'unexpected file record',
    ({ program }) => Object.assign(program, { copies: COPIES.map((wasm) => ({ wasm })) }),
  ],
  [
    'more files than a program can have',
    'invalid copies',
    ({ program }) => program.copies.push(program.copies[0]!),
  ],
  [
    'no list of files',
    'invalid copies',
    ({ program }) => Reflect.deleteProperty(program, 'copies'),
  ],
  [
    'a file that is not an artifact',
    'missing artifact bash.fork.wasm.gz',
    ({ family }) => {
      family.artifacts = family.artifacts.filter((file) => file.filename !== 'bash.fork.wasm.gz')
    },
  ],
  [
    'an artifact of another type',
    'bash.fork.wasm media type',
    ({ family }) => {
      const file = family.artifacts.find((artifact) => artifact.filename === 'bash.fork.wasm')!
      Object.assign(file, { mediaType: 'text/plain' })
    },
  ],
  [
    'addresses inside the receipt',
    'unexpected addresses',
    ({ program }) =>
      Object.assign(program.prepared, { copies: ['https://other.example/fork.wasm'] }),
  ],
]

test.each(invalid)('a catalog with %s is refused', async (_label, message, mutate) => {
  const input = catalog()
  mutate(input)
  await expect(buildImage(input.release, SELECTION)).rejects.toThrow(message)
})

test('schema 6 lists no files for a program that carries its own copies', async () => {
  const { program, release } = catalog()
  program.copies = []
  const image = await buildImage(release, SELECTION)
  expect(image.units[0]!.receipt.copies).toEqual([])
})
