import { catalogProgram } from './fixtures/catalog-program'
import { expect, test } from 'bun:test'
import { createDeterministicTarGz } from '@waffle-os/runtime/tooling'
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
import { readPayloadArchive } from '../../src/session/archive.ts'
import {
  CONTROL,
  Mode,
  CURRENT,
  imagePath,
  PYTHON,
  PYTHON_STDLIB_KEY,
  ROOT_MOUNT,
  SKEL_MOUNT,
  type Image,
} from '../../src/session/catalog.ts'
import { decode, encode, rooted, stat, write } from '../../src/session/disk.ts'
import { readManifest } from '../../src/session/inventory.ts'
import { fixture } from './fixture'
import { buildRawTarEntry, buildTar, PYTHON_PATH, VALID_ENTRIES } from './fixtures/python-archive'
import {
  BLENDER,
  BLENDER_CONFIG_PATH,
  BLENDER_CONFIG_REL,
  BLENDER_ENTRIES,
  BLENDER_MOUNT,
  BLENDER_RESOURCES_KEY,
  BLENDER_SCRIPT_REL,
  dualFamilyImage,
  makeUnit,
} from './fixtures/payloads'
import { intercept } from './fixtures/publication'

const BTOP_CONF_PATH = '.config/btop/btop.conf'
const BTOP_CONF_TEXT = `shown_boxes = "cpu proc"
proc_mem_bytes = True
show_disks = False
show_cpu_freq = False
`
const BTOP_ARCHIVE = createDeterministicTarGz([
  { path: BTOP_CONF_PATH, bytes: Buffer.from(BTOP_CONF_TEXT), mode: 0o644 },
])
const MUST_NOT_FETCH = 'data:,must-not-fetch'
const signal = new AbortController().signal

function syntheticProgram(id: string) {
  const bytes = encode(id + '-wasm')
  return catalogProgram(id, { bytes: bytes.byteLength, sha256: sha256Hex(bytes) })
}

function catalogPayloadEntry(
  family: string,
  name: string,
  mountPath: string,
  entries: readonly (readonly [string, string])[],
) {
  const filename = `${family}-${name}.tgz`
  const { compressed, descriptor } = buildTar(entries, { family, name, mountPath })
  return {
    compressed,
    artifact: {
      filename,
      mediaType: GZIP_MEDIA_TYPE,
      bytes: compressed.byteLength,
      sha256: descriptor.sha256,
    },
    payload: {
      name,
      filename,
      mountPath,
      descriptor: {
        compressedBytes: descriptor.compressedBytes,
        compressedSha256: descriptor.sha256,
        tarBytes: descriptor.tarBytes,
        payloadCount: descriptor.payloadFiles,
        payloadBytes: descriptor.payloadBytes,
      },
    },
  }
}

function syntheticCatalog() {
  const pythonExec = syntheticProgram(PYTHON)
  const stdlib = catalogPayloadEntry(PYTHON, 'stdlib', ROOT_MOUNT, VALID_ENTRIES)
  const blenderExec = syntheticProgram(BLENDER)
  const resources = catalogPayloadEntry(BLENDER, 'resources', BLENDER_MOUNT, BLENDER_ENTRIES)
  const btopExec = syntheticProgram('btop')
  const btopPayload = {
    name: 'home-defaults',
    filename: 'btop-home-defaults.tgz',
    mountPath: SKEL_MOUNT,
    descriptor: {
      compressedBytes: BTOP_ARCHIVE.byteLength,
      compressedSha256: sha256Hex(BTOP_ARCHIVE),
      tarBytes: 2048,
      payloadCount: 1,
      payloadBytes: Buffer.byteLength(BTOP_CONF_TEXT),
    },
  }
  const btopArtifact = {
    filename: 'btop-home-defaults.tgz',
    mediaType: GZIP_MEDIA_TYPE,
    bytes: BTOP_ARCHIVE.byteLength,
    sha256: sha256Hex(BTOP_ARCHIVE),
  }
  const pythonFamily: CatalogFamily = {
    name: PYTHON,
    programs: [pythonExec.program],
    artifacts: pythonExec.artifacts.concat(stdlib.artifact),
    payloads: [stdlib.payload],
    requires: [],
  }
  const blenderFamily: CatalogFamily = {
    name: BLENDER,
    programs: [blenderExec.program],
    artifacts: blenderExec.artifacts.concat(resources.artifact),
    payloads: [resources.payload],
    requires: [{ family: PYTHON, payload: 'stdlib' }],
  }
  const btopFamily: CatalogFamily = {
    name: 'btop',
    programs: [btopExec.program],
    artifacts: btopExec.artifacts.concat(btopArtifact),
    payloads: [btopPayload],
    requires: [],
  }
  const catalog: ProgramReleaseCatalog = {
    schema: RELEASE_SCHEMA,
    tag: RELEASE_TAG,
    assetBase: RELEASE_BASE,
    runtime: {
      name: '@waffle-os/runtime',
      version: '0.0.207',
      url: '',
      bytes: 0,
      sha256: '',
      waffleHostInterface: HOST_INTERFACE,
    },
    baseFamilies: [],
    shellFamilies: [],
    families: [pythonFamily, blenderFamily, btopFamily],
  }
  const fetchHome = async () => new Response(new Uint8Array(BTOP_ARCHIVE))
  return { catalog, pythonFamily, blenderFamily, btopFamily, fetchHome }
}

test('buildImage supports non-root subtree payloads, cross-family requires, and content-hashed identity', async () => {
  const { catalog, blenderFamily, fetchHome } = syntheticCatalog()
  const image = await buildImage(catalog, [PYTHON, BLENDER, 'btop'], fetchHome)

  expect(Object.keys(image.payloads)).toEqual([PYTHON_STDLIB_KEY, BLENDER_RESOURCES_KEY])
  expect(image.payloads[BLENDER_RESOURCES_KEY]).toMatchObject({
    key: BLENDER_RESOURCES_KEY,
    family: BLENDER,
    name: 'resources',
    mountPath: BLENDER_MOUNT,
    url: `${RELEASE_BASE}blender-resources.tgz`,
    payloadFiles: BLENDER_ENTRIES.length,
  })
  expect(image.homeDefault).toEqual({ path: BTOP_CONF_PATH, text: BTOP_CONF_TEXT })

  const pythonUnit = image.units.find((unit) => unit.name === PYTHON)!
  const blenderUnit = image.units.find((unit) => unit.name === BLENDER)!
  const btopUnit = image.units.find((unit) => unit.name === 'btop')!
  expect(pythonUnit.file.path).toBe(PYTHON_PATH)
  expect(pythonUnit.payloads).toEqual([PYTHON_STDLIB_KEY])
  expect(blenderUnit.file.path).toBe('/usr/bin/blender')
  expect(blenderUnit.payloads).toEqual([BLENDER_RESOURCES_KEY, PYTHON_STDLIB_KEY])
  expect(btopUnit.payloads).toEqual([])

  // Mirror assetBase leaves image.id unchanged; changing requires or mountPath updates image.id.
  const withoutBtop = await buildImage(catalog, [PYTHON, BLENDER])
  const mirrored = await buildImage({ ...catalog, assetBase: 'https://mirror.example/v6/' }, [
    PYTHON,
    BLENDER,
  ])
  expect(mirrored.id).toBe(withoutBtop.id)
  expect(mirrored.payloads[BLENDER_RESOURCES_KEY]?.url).toBe(
    'https://mirror.example/v6/blender-resources.tgz',
  )

  const changedRequires = await buildImage(
    {
      ...catalog,
      families: catalog.families.map((family) =>
        family === blenderFamily ? { ...family, requires: [] } : family,
      ),
    },
    [PYTHON, BLENDER],
  )
  expect(changedRequires.id).not.toBe(withoutBtop.id)
})

const invalidCatalogCases: readonly (readonly [
  string,
  (ctx: ReturnType<typeof syntheticCatalog>) => readonly string[] | undefined,
])[] = [
  ['requires unselected family', () => [BLENDER]],
  [
    'requires self',
    ({ blenderFamily }) => {
      ;(blenderFamily.requires as { family: string; payload: string }[]).push({
        family: BLENDER,
        payload: 'resources',
      })
      return [PYTHON, BLENDER]
    },
  ],
  [
    'requires undeclared payload',
    ({ blenderFamily }) => {
      ;(blenderFamily.requires as { family: string; payload: string }[]).push({
        family: PYTHON,
        payload: 'missing',
      })
      return [PYTHON, BLENDER]
    },
  ],
  [
    'duplicate requires entry',
    ({ blenderFamily }) => {
      ;(blenderFamily.requires as { family: string; payload: string }[]).push({
        family: PYTHON,
        payload: 'stdlib',
      })
      return [PYTHON, BLENDER]
    },
  ],
  [
    'requires /etc/skel home-defaults payload',
    ({ blenderFamily }) => {
      ;(blenderFamily.requires as { family: string; payload: string }[]).push({
        family: 'btop',
        payload: 'home-defaults',
      })
      return [PYTHON, BLENDER, 'btop']
    },
  ],
  [
    'invalid payload name (uppercase)',
    ({ blenderFamily }) => {
      ;(blenderFamily.payloads[0] as { name: string }).name = 'Resources'
      return [PYTHON, BLENDER]
    },
  ],
  [
    'invalid mountPath (trailing slash)',
    ({ blenderFamily }) => {
      ;(blenderFamily.payloads[0] as { mountPath: string }).mountPath = '/usr/share/blender/5.2/'
      return [PYTHON, BLENDER]
    },
  ],
  [
    'invalid mountPath (relative)',
    ({ blenderFamily }) => {
      ;(blenderFamily.payloads[0] as { mountPath: string }).mountPath = 'usr/share/blender/5.2'
      return [PYTHON, BLENDER]
    },
  ],
  [
    'invalid mountPath (parent segment)',
    ({ blenderFamily }) => {
      ;(blenderFamily.payloads[0] as { mountPath: string }).mountPath = '/usr/../etc'
      return [PYTHON, BLENDER]
    },
  ],
  [
    'invalid image mountPath outside allowed roots',
    ({ blenderFamily }) => {
      ;(blenderFamily.payloads[0] as { mountPath: string }).mountPath = '/opt/blender'
      return [PYTHON, BLENDER]
    },
  ],
  [
    'mountPath colliding with program executable path',
    ({ blenderFamily }) => {
      ;(blenderFamily.payloads[0] as { mountPath: string }).mountPath = '/usr/bin/blender'
      return [PYTHON, BLENDER]
    },
  ],
]

for (const [label, mutate] of invalidCatalogCases) {
  test(`buildImage rejects invalid catalog (${label})`, async () => {
    const ctx = syntheticCatalog()
    const selection = mutate(ctx)
    await expect(buildImage(ctx.catalog, selection, ctx.fetchHome)).rejects.toThrow()
  })
}

test('readPayloadArchive mounts non-root payloads and rejects disallowed tar entries and collisions', async () => {
  const valid = buildTar(BLENDER_ENTRIES, {
    family: BLENDER,
    name: 'resources',
    mountPath: BLENDER_MOUNT,
  })
  const members = await readPayloadArchive(valid.compressed, valid.descriptor, signal)
  expect(Array.from(members.keys())).toEqual([
    BLENDER_CONFIG_PATH,
    `${BLENDER_MOUNT}/${BLENDER_SCRIPT_REL}`,
  ])
  expect(decode(members.get(BLENDER_CONFIG_PATH)!)).toBe('ocio_profile_version: 2\n')

  const duplicate = buildTar(
    [
      ['a.txt', 'one'],
      ['a.txt', 'two'],
    ],
    { family: BLENDER, name: 'resources', mountPath: BLENDER_MOUNT },
  )
  await expect(
    readPayloadArchive(duplicate.compressed, duplicate.descriptor, signal),
  ).rejects.toThrow('Duplicate payload tar path')

  const fileDir = buildTar(
    [
      ['scripts', 'not-a-dir'],
      ['scripts/init.py', 'child'],
    ],
    { family: BLENDER, name: 'resources', mountPath: BLENDER_MOUNT },
  )
  await expect(readPayloadArchive(fileDir.compressed, fileDir.descriptor, signal)).rejects.toThrow(
    'Payload file is also a directory',
  )

  const wasmMember = buildTar([['scripts/bad.wasm', 'nope']], {
    family: BLENDER,
    name: 'resources',
    mountPath: BLENDER_MOUNT,
  })
  await expect(
    readPayloadArchive(wasmMember.compressed, wasmMember.descriptor, signal),
  ).rejects.toThrow('Unexpected payload tar path')

  for (const [label, type, linkname] of [
    ['symlink', '2', 'target'],
    ['hardlink', '1', 'target'],
    ['directory', '5', ''],
    ['gnu longname', 'L', ''],
  ] as const) {
    const raw = buildRawTarEntry('entry', type === '5' ? '' : 'data', type, { linkname })
    await expect(
      readPayloadArchive(raw.compressed, raw.descriptor, signal),
      label,
    ).rejects.toThrow()
  }
})

const crossPayloadCases = [
  [
    'same mounted file path',
    buildTar([['conflict.txt', 'beta']], {
      family: 'beta',
      name: 'data',
      mountPath: '/usr/share/shared',
    }),
  ],
  [
    'file-vs-directory collision',
    buildTar([['conflict.txt/child.txt', 'beta']], {
      family: 'beta',
      name: 'data',
      mountPath: '/usr/share/shared',
    }),
  ],
] as const

test.each(crossPayloadCases)(
  'publisher fails closed on cross-payload %s without disturbing the live generation',
  async (_, colliding) => {
    const alphaPayload = buildTar([['conflict.txt', 'alpha']], {
      family: 'alpha',
      name: 'data',
      mountPath: '/usr/share/shared',
    })
    const alpha = makeUnit('alpha', 'alpha', '/usr/bin/alpha', ['alpha/data'])
    const beta = makeUnit('beta', 'beta', '/usr/bin/beta', ['beta/data'])
    const image: Image = {
      id: '3'.repeat(64),
      release: RELEASE_TAG,
      host: HOST_INTERFACE,
      units: [alpha.unit, beta.unit],
      urls: { alpha: alpha.url, beta: beta.url },
      payloads: {
        'alpha/data': alphaPayload.descriptor,
        'beta/data': { ...colliding.descriptor, url: MUST_NOT_FETCH },
      },
    }
    const { session, platform, disk } = fixture(image)
    try {
      await session.open()
      await session.installProgram('alpha')
      const before = await session.status()
      platform.image.payloads = {
        ...platform.image.payloads,
        'beta/data': colliding.descriptor,
      }
      const error = await session.installProgram('beta').catch((cause: unknown) => cause)
      expect(error).toBeInstanceOf(Error)
      expect(String(error)).toContain('Unexpected workspace entry')
      const after = await session.status()
      expect(after.generation).toBe(before.generation)
      expect(after.installed).toBe(1)
      await rooted(await disk, async (root) => {
        const current = await readManifest(root, after.generation)
        expect(Object.keys(current.payloads)).toEqual(['alpha/data'])
      })
    } finally {
      await session.close()
    }
  },
)

test('publisher fails closed when a payload file collides with a program executable path', async () => {
  const alphaPayload = buildTar([['conflict.txt', 'alpha']], {
    family: 'alpha',
    name: 'data',
    mountPath: '/usr/share/shared',
  })
  const programCollision = buildTar([['alpha', 'hijack']], {
    family: 'gamma',
    name: 'data',
    mountPath: '/usr/bin',
  })
  const alpha = makeUnit('alpha', 'alpha', '/usr/bin/alpha', ['alpha/data'])
  const gamma = makeUnit('gamma', 'gamma', '/usr/bin/gamma', ['gamma/data'])
  const { session } = fixture({
    id: '4'.repeat(64),
    release: RELEASE_TAG,
    host: HOST_INTERFACE,
    units: [alpha.unit, gamma.unit],
    urls: { alpha: MUST_NOT_FETCH, gamma: gamma.url },
    payloads: {
      'alpha/data': alphaPayload.descriptor,
      'gamma/data': programCollision.descriptor,
    },
  })
  try {
    await session.open()
    const error = await session.installProgram('gamma').catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(Error)
    expect(String(error)).toContain('Unexpected workspace entry')
    expect((await session.status()).installed).toBe(0)
  } finally {
    await session.close()
  }
})

test('concurrent hydration of two families sharing python/stdlib downloads the shared payload once', async () => {
  const base = dualFamilyImage({ id: '5' })
  const counts = new Map<string, number>()
  const bothStarted = {
    python: Promise.withResolvers<void>(),
    blender: Promise.withResolvers<void>(),
  }
  const releaseStdlib = Promise.withResolvers<void>()
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname
      counts.set(path, (counts.get(path) ?? 0) + 1)
      if (path === '/python.wasm') {
        bothStarted.python.resolve()
        return new Response(new Uint8Array(base.py.bytes))
      }
      if (path === '/blender.wasm') {
        bothStarted.blender.resolve()
        return new Response(new Uint8Array(base.bl.bytes))
      }
      if (path === '/python-stdlib.tgz') {
        await releaseStdlib.promise
        return new Response(new Uint8Array(base.stdlib.compressed))
      }
      if (path === '/blender-resources.tgz') {
        return new Response(new Uint8Array(base.resources.compressed))
      }
      return new Response(null, { status: 404 })
    },
  })
  const origin = server.url.href
  const { image } = dualFamilyImage({
    id: '5',
    pythonUrl: origin + 'python.wasm',
    blenderUrl: origin + 'blender.wasm',
    stdlibUrl: origin + 'python-stdlib.tgz',
    blenderResourcesUrl: origin + 'blender-resources.tgz',
  })

  const { session, disk } = fixture(image)
  try {
    await session.open()
    const installs = Promise.all([session.installProgram(PYTHON), session.installProgram(BLENDER)])
    await Promise.all([bothStarted.python.promise, bothStarted.blender.promise])
    releaseStdlib.resolve()
    await installs

    expect(counts.get('/python-stdlib.tgz')).toBe(1)
    expect(counts.get('/blender-resources.tgz')).toBe(1)
    const status = await session.status()
    expect(status).toMatchObject({ installed: 2, pending: 0, failed: 0 })
    await rooted(await disk, async (root) => {
      const manifest = await readManifest(root, status.generation)
      expect(manifest.payloads).toEqual({
        [PYTHON_STDLIB_KEY]: base.stdlib.descriptor.sha256,
        [BLENDER_RESOURCES_KEY]: base.resources.descriptor.sha256,
      })
      const genBase = imagePath(status.generation)
      expect(decode((await root.readFile(genBase + '/usr/local/lib/python3.15/os.py')).bytes)).toBe(
        'name = "posix"\n',
      )
      expect(decode((await root.readFile(genBase + BLENDER_CONFIG_PATH)).bytes)).toBe(
        'ocio_profile_version: 2\n',
      )
    })
  } finally {
    releaseStdlib.resolve()
    await session.close()
    await server.stop(true)
  }
})

test('upgrades reuse unchanged payloads independently in both directions without redownloading executables', async () => {
  const v1 = dualFamilyImage({ id: '6' })
  const { session, platform, disk, lazyCalls } = fixture(v1.image)
  try {
    await session.open()
    await session.installProgram(BLENDER)
    await session.installProgram(PYTHON)
    const gen1 = (await session.status()).generation
    const gen1Inodes = await rooted(await disk, async (root) => {
      const base = imagePath(gen1)
      return {
        osPy: (await root.stat(base + '/usr/local/lib/python3.15/os.py')).ino,
        ocio: (await root.stat(base + BLENDER_CONFIG_PATH)).ino,
      }
    })
    await session.close()

    // Upgrade A: update blender/resources only -> python/stdlib and both .wasm binaries are reused.
    const v2 = dualFamilyImage({
      id: '7',
      blenderEntries: BLENDER_ENTRIES.concat([['scripts/new.py', 'v2 = True\n']]),
      stdlibUrl: MUST_NOT_FETCH,
      pythonUrl: MUST_NOT_FETCH,
      blenderUrl: MUST_NOT_FETCH,
    })
    platform.image = v2.image
    await session.open()
    expect(lazyCalls[1]!.spec.prefixes).toEqual([
      `${BLENDER_MOUNT}/`,
      `/${CURRENT}${BLENDER_MOUNT}/`,
    ])
    const afterBootV2 = await session.status()
    expect(afterBootV2).toMatchObject({ installed: 1, pending: 1, failed: 0 })
    await rooted(await disk, async (root) => {
      const manifest = await readManifest(root, afterBootV2.generation)
      expect(manifest.payloads).toEqual({ [PYTHON_STDLIB_KEY]: v1.stdlib.descriptor.sha256 })
    })
    await session.installProgram(BLENDER)
    const gen2 = (await session.status()).generation
    const gen2Inodes = await rooted(await disk, async (root) => {
      const base = imagePath(gen2)
      expect(decode((await root.readFile(base + `${BLENDER_MOUNT}/scripts/new.py`)).bytes)).toBe(
        'v2 = True\n',
      )
      return {
        osPy: (await root.stat(base + '/usr/local/lib/python3.15/os.py')).ino,
        ocio: (await root.stat(base + BLENDER_CONFIG_PATH)).ino,
      }
    })
    expect(gen2Inodes.osPy).toBe(gen1Inodes.osPy)
    await session.close()

    // Upgrade B: update python/stdlib only -> blender/resources and both .wasm binaries are reused.
    const v3 = dualFamilyImage({
      id: '8',
      stdlibEntries: VALID_ENTRIES.concat([['usr/local/lib/python3.15/v3.py', 'v3 = True\n']]),
      blenderEntries: BLENDER_ENTRIES.concat([['scripts/new.py', 'v2 = True\n']]),
      blenderResourcesUrl: MUST_NOT_FETCH,
      pythonUrl: MUST_NOT_FETCH,
      blenderUrl: MUST_NOT_FETCH,
    })
    platform.image = v3.image
    await session.open()
    expect(lazyCalls[2]!.spec.prefixes).toEqual([
      '/usr/local/lib/python3.15/',
      `/${CURRENT}/usr/local/lib/python3.15/`,
    ])
    const afterBootV3 = await session.status()
    expect(afterBootV3).toMatchObject({ installed: 0, pending: 2, failed: 0 })
    await rooted(await disk, async (root) => {
      const manifest = await readManifest(root, afterBootV3.generation)
      expect(manifest.payloads).toEqual({
        [BLENDER_RESOURCES_KEY]: v2.resources.descriptor.sha256,
      })
    })
    await session.installProgram(BLENDER)
    await session.installProgram(PYTHON)
    const gen3 = (await session.status()).generation
    expect(await session.status()).toMatchObject({ installed: 2, pending: 0, failed: 0 })
    await rooted(await disk, async (root) => {
      const base = imagePath(gen3)
      expect((await root.stat(base + BLENDER_CONFIG_PATH)).ino).toBe(gen2Inodes.ocio)
      expect(decode((await root.readFile(base + '/usr/local/lib/python3.15/v3.py')).bytes)).toBe(
        'v3 = True\n',
      )
    })
  } finally {
    await session.close()
  }
})

test('lazy-path access under a non-root subtree hydrates the owning unit and its required payloads', async () => {
  const ready = dualFamilyImage({ id: '9' })
  const broken = dualFamilyImage({
    id: '9',
    pythonUrl: MUST_NOT_FETCH,
    blenderResourcesUrl: MUST_NOT_FETCH,
    stdlibUrl: MUST_NOT_FETCH,
  })
  const { session, platform, disk, lazyCalls } = fixture(broken.image)
  try {
    await session.open()
    const blenderError = await session.installProgram(BLENDER).catch((cause: unknown) => cause)
    expect(blenderError).toBeInstanceOf(Error)
    const pythonError = await session.installProgram(PYTHON).catch((cause: unknown) => cause)
    expect(pythonError).toBeInstanceOf(Error)
    const registration = lazyCalls[0]!
    expect(registration.spec.prefixes).toEqual([
      '/usr/local/lib/python3.15/',
      `/${CURRENT}/usr/local/lib/python3.15/`,
      `${BLENDER_MOUNT}/`,
      `/${CURRENT}${BLENDER_MOUNT}/`,
    ])
    expect(registration.marked).toEqual([])
    platform.image.payloads = ready.image.payloads
    await Promise.all([
      registration.materialize(BLENDER_CONFIG_PATH, signal),
      registration.materialize(`/${CURRENT}${BLENDER_CONFIG_PATH}`, signal),
    ])
    const status = await session.status()
    expect(status).toMatchObject({ installed: 1, pending: 0, failed: 1 })
    expect(registration.marked).toEqual([
      {
        prefixes: [
          `${BLENDER_MOUNT}/`,
          `/${CURRENT}${BLENDER_MOUNT}/`,
          '/usr/local/lib/python3.15/',
          `/${CURRENT}/usr/local/lib/python3.15/`,
        ],
      },
    ])
    await rooted(await disk, async (root) => {
      const base = imagePath(status.generation)
      expect(decode((await root.readFile(base + BLENDER_CONFIG_PATH)).bytes)).toBe(
        'ocio_profile_version: 2\n',
      )
      expect(decode((await root.readFile(base + '/usr/local/lib/python3.15/os.py')).bytes)).toBe(
        'name = "posix"\n',
      )
    })
    await session.close()

    await session.open()
    expect(registration.disposed).toBe(true)
    expect(lazyCalls).toHaveLength(1)
  } finally {
    await session.close()
  }
})

async function upgradeWithEdit() {
  const app = fixture()
  const { session, disk, platform } = app
  await session.open()
  const { generation } = await session.status()
  const path = imagePath(generation) + '/usr/bin/custom'
  await rooted(await disk, async (root) => {
    await write(root, path, encode('saved'), Mode.Data, signal)
    await root.sync()
  })
  await session.close()
  const { image, py } = dualFamilyImage({ id: 'a' })
  platform.image = image
  await session.open()
  const current = await session.status()
  expect(current.held).toEqual([generation])
  return { session, disk, fs: app.fs, generation, path, current, py }
}

test('pkg clean rechecks the reviewed edit after an install finishes during confirmation', async () => {
  const { session, disk, generation, path } = await upgradeWithEdit()
  try {
    const cleaning = session.cleanImages(async (paths) => {
      expect(paths).toContain('/' + path)
      await session.installProgram(PYTHON)
      const replacement = 'home/user/replacement'
      await rooted(await disk, (root) => write(root, replacement, encode('new'), Mode.Data, signal))
      await rooted(await disk, (root) => root.rename(replacement, path))
      return true
    })
    const result = await cleaning.catch((error: unknown) => error)
    expect(result).toEqual(new Error('Files changed. Review them again.'))
    expect(await session.status()).toMatchObject({ installed: 1, failed: 0, held: [generation] })
    await rooted(await disk, async (root) => {
      expect(decode((await root.readFile(path)).bytes)).toBe('new')
    })
    expect(await session.cleanImages(async () => true)).toBe(true)
  } finally {
    await session.close()
  }
})

test('a second pkg clean skips an image already removed by the first', async () => {
  const { session, disk, fs, generation } = await upgradeWithEdit()
  let second: Promise<boolean> | undefined
  intercept(fs, (root) => {
    const unlink = root.unlink.bind(root)
    root.unlink = async (path, options) => {
      const result = await unlink(path, options)
      if (path === CONTROL + '/hold-' + generation) second = session.cleanImages(async () => false)
      return result
    }
  })
  try {
    expect(await session.cleanImages(async () => true)).toBe(true)
    expect(await second).toBe(true)
    expect((await session.status()).held).toEqual([])
    expect(await rooted(await disk, (root) => stat(root, imagePath(generation)))).toBeUndefined()
  } finally {
    await session.close()
  }
})

test('pkg clean confirmed during a library switch retires only the reviewed image', async () => {
  const { session, disk, fs, generation, path, current, py } = await upgradeWithEdit()
  const reviewing = Promise.withResolvers<void>()
  const switched = Promise.withResolvers<void>()
  const other = imagePath(current.generation) + '/usr/bin/other'
  intercept(fs, (root) => {
    const replace = root.replaceSymlink.bind(root)
    root.replaceSymlink = async (...args) => {
      const result = await replace(...args)
      switched.resolve()
      await write(root, other, encode('keep'), Mode.Data, signal)
      return result
    }
  })
  try {
    const cleaning = session.cleanImages(async (paths) => {
      expect(paths).toContain('/' + path)
      reviewing.resolve()
      await switched.promise
      return true
    })
    await Promise.race([reviewing.promise, cleaning])
    const [cleaned] = await Promise.all([cleaning, session.installProgram(PYTHON)])
    expect(cleaned).toBe(true)
    const after = await session.status()
    expect(after).toMatchObject({ installed: 1, failed: 0, held: [] })
    await rooted(await disk, async (root) => {
      expect(await stat(root, imagePath(generation))).toBeUndefined()
      expect(decode((await root.readFile(other)).bytes)).toBe('keep')
      expect((await root.readFile(imagePath(after.generation) + PYTHON_PATH)).bytes).toEqual(
        py.bytes,
      )
    })
  } finally {
    switched.resolve()
    await session.close()
  }
})

test('lazy-path matches exact mountPath lookups, rejects sibling prefixes, and delays markMaterialized for shared mountPaths', async () => {
  const sharedMount = '/usr/share/shared'
  const alphaPayload = buildTar([['alpha.txt', 'alpha']], {
    family: 'alpha',
    name: 'data',
    mountPath: sharedMount,
  })
  const betaPayload = buildTar([['beta.txt', 'beta']], {
    family: 'beta',
    name: 'data',
    mountPath: sharedMount,
  })
  const alpha = makeUnit('alpha', 'alpha', '/usr/bin/alpha', ['alpha/data'])
  const beta = makeUnit('beta', 'beta', '/usr/bin/beta', ['beta/data'])
  const broken: Image = {
    id: 'b'.repeat(64),
    release: RELEASE_TAG,
    host: HOST_INTERFACE,
    units: [alpha.unit, beta.unit],
    urls: { alpha: alpha.url, beta: beta.url },
    payloads: {
      'alpha/data': { ...alphaPayload.descriptor, url: MUST_NOT_FETCH },
      'beta/data': { ...betaPayload.descriptor, url: MUST_NOT_FETCH },
    },
  }
  const { session, platform, disk, lazyCalls } = fixture(broken)
  try {
    await session.open()
    await session.installProgram('alpha').catch(() => {})
    await session.installProgram('beta').catch(() => {})
    const registration = lazyCalls[0]!
    expect(registration.spec.prefixes).toEqual([`${sharedMount}/`, `/${CURRENT}${sharedMount}/`])

    // Sibling prefix must NOT trigger hydration even when payloads are restored.
    platform.image.payloads = {
      'alpha/data': alphaPayload.descriptor,
      'beta/data': { ...betaPayload.descriptor, url: MUST_NOT_FETCH },
    }
    await registration.materialize(`${sharedMount}2`, signal)
    await registration.materialize(`${sharedMount}2/file.txt`, signal)
    expect((await session.status()).installed).toBe(0)

    // Hydrating only alpha/data must NOT mark the shared prefix materialized while beta/data is pending.
    await session.installProgram('alpha')
    expect((await session.status()).installed).toBe(1)
    expect(registration.marked).toEqual([])

    // Exact mountPath lookup (without trailing slash) hydrates remaining beta/data and then retires the prefix.
    platform.image.payloads = {
      'alpha/data': alphaPayload.descriptor,
      'beta/data': betaPayload.descriptor,
    }
    await registration.materialize(sharedMount, signal)
    expect((await session.status()).installed).toBe(2)
    expect(registration.marked).toEqual([
      { prefixes: [`${sharedMount}/`, `/${CURRENT}${sharedMount}/`] },
    ])
    await rooted(await disk, async (root) => {
      const base = imagePath((await session.status()).generation)
      expect(decode((await root.readFile(`${base}${sharedMount}/alpha.txt`)).bytes)).toBe('alpha')
      expect(decode((await root.readFile(`${base}${sharedMount}/beta.txt`)).bytes)).toBe('beta')
    })
  } finally {
    await session.close()
  }
})

test('upgrade with changed mountPath and identical tarball sha256 re-mounts instead of reusing stale paths', async () => {
  const firstMount = '/usr/share/blender/5.2'
  const secondMount = '/usr/share/blender/5.3'
  const v1Tar = buildTar(BLENDER_ENTRIES, {
    family: BLENDER,
    name: 'resources',
    mountPath: firstMount,
  })
  const v2Tar = buildTar(BLENDER_ENTRIES, {
    family: BLENDER,
    name: 'resources',
    mountPath: secondMount,
  })
  expect(v2Tar.descriptor.sha256).toBe(v1Tar.descriptor.sha256)
  const bl = makeUnit(BLENDER, BLENDER, '/usr/bin/blender', [BLENDER_RESOURCES_KEY])
  const imageV1: Image = {
    id: 'c'.repeat(64),
    release: RELEASE_TAG,
    host: HOST_INTERFACE,
    units: [bl.unit],
    urls: { [BLENDER]: bl.url },
    payloads: { [BLENDER_RESOURCES_KEY]: v1Tar.descriptor },
  }
  const imageV2: Image = {
    id: 'd'.repeat(64),
    release: RELEASE_TAG,
    host: HOST_INTERFACE,
    units: [bl.unit],
    urls: { [BLENDER]: MUST_NOT_FETCH },
    payloads: { [BLENDER_RESOURCES_KEY]: v2Tar.descriptor },
  }
  const { session, platform, disk } = fixture(imageV1)
  try {
    await session.open()
    await session.installProgram(BLENDER)
    await session.close()

    platform.image = imageV2
    await session.open()
    expect((await session.status()).installed).toBe(0)
    await session.installProgram(BLENDER)
    const gen2 = (await session.status()).generation
    await rooted(await disk, async (root) => {
      const manifest = await readManifest(root, gen2)
      expect(manifest.payloads).toEqual({ [BLENDER_RESOURCES_KEY]: v2Tar.descriptor.sha256 })
      const base = imagePath(gen2)
      expect(
        decode((await root.readFile(`${base}${secondMount}/${BLENDER_CONFIG_REL}`)).bytes),
      ).toBe('ocio_profile_version: 2\n')
      expect(await stat(root, `${base}${firstMount}/${BLENDER_CONFIG_REL}`)).toBeUndefined()
    })
    await session.close()

    // Reopen must pass checkMembership cleanly without triggering another upgrade.
    await session.open()
    expect((await session.status()).generation).toBe(gen2)
  } finally {
    await session.close()
  }
})

test('only the published package owns its subtree beside the kernel time zones', async () => {
  const { session, disk, platform } = fixture(dualFamilyImage({ id: 'b' }).image)
  const subtree = 'usr/share/blender'
  try {
    await session.open()
    await session.installProgram(BLENDER)
    await rooted(await disk, async (root) => {
      expect(decode(await root.readlink(subtree))).toBe(`/${CURRENT}/${subtree}`)
      await root.symlink('/home/user', 'usr/share/other')
    })
    await session.close()
    platform.image = { ...platform.image, id: 'c'.repeat(64), units: [], payloads: {}, urls: {} }
    await session.open()
    expect((await session.status()).installed).toBe(0)
    await rooted(await disk, async (root) => {
      expect(await stat(root, subtree)).toBeUndefined()
      expect(decode(await root.readlink('usr/share/other'))).toBe('/home/user')
    })
  } finally {
    await session.close()
  }
})

async function installDualFamily(id: string) {
  const initial = dualFamilyImage({ id })
  const app = fixture(initial.image)
  await app.session.open()
  await app.session.installProgram(BLENDER)
  await app.session.installProgram(PYTHON)
  const generation = (await app.session.status()).generation
  await app.session.close()
  await app.session.open()
  expect(await app.session.cleanImages(async () => false)).toBe(true)
  return { ...app, initial, generation }
}

test('payload-only upgrade recovers a payload-bearing executable from a surviving hard-link alias', async () => {
  const { session, platform, disk, initial: v1, generation: gen1 } = await installDualFamily('e')
  try {
    await session.close()

    // Remove the primary executable path, leaving only the hard-link alias /bin/blender intact.
    await rooted(await disk, async (root) => {
      await root.unlink(`${imagePath(gen1)}/usr/bin/blender`)
      await root.sync()
    })

    const v2 = dualFamilyImage({
      id: 'f',
      blenderEntries: BLENDER_ENTRIES.concat([['scripts/recovered.py', 'ok = True\n']]),
      stdlibUrl: MUST_NOT_FETCH,
      pythonUrl: MUST_NOT_FETCH,
      blenderUrl: MUST_NOT_FETCH,
    })
    platform.image = v2.image
    await session.open()
    expect((await session.status()).held).toEqual([gen1])
    await session.installProgram(BLENDER)
    const status = await session.status()
    expect(status).toMatchObject({ installed: 2, pending: 0, failed: 0 })
    await rooted(await disk, async (root) => {
      const base = imagePath(status.generation)
      expect(decode((await root.readFile(`${base}/usr/bin/blender`)).bytes)).toBe(
        decode(v1.bl.bytes),
      )
    })
  } finally {
    await session.close()
  }
})

test('tampering one file of an unchanged payload forces redownload of that payload while reusing other intact payloads', async () => {
  const { session, platform, disk, initial: v1, generation: gen1 } = await installDualFamily('1')
  try {
    const osPyIno = await rooted(await disk, async (root) => {
      const base = imagePath(gen1)
      const ino = (await root.stat(`${base}/usr/local/lib/python3.15/os.py`)).ino
      await root.unlink(`${base}${BLENDER_CONFIG_PATH}`)
      await root.sync()
      return ino
    })
    await session.close()

    const v2 = dualFamilyImage({
      id: '2',
      stdlibUrl: MUST_NOT_FETCH,
      pythonUrl: MUST_NOT_FETCH,
      blenderUrl: MUST_NOT_FETCH,
    })
    platform.image = v2.image
    await session.open()
    const afterBoot = await session.status()
    expect(afterBoot.held).toEqual([gen1])
    expect(afterBoot).toMatchObject({ installed: 1, pending: 1, failed: 0 })
    await rooted(await disk, async (root) => {
      const manifest = await readManifest(root, afterBoot.generation)
      expect(manifest.payloads).toEqual({ [PYTHON_STDLIB_KEY]: v1.stdlib.descriptor.sha256 })
    })
    await session.installProgram(BLENDER)
    const gen2 = (await session.status()).generation
    await rooted(await disk, async (root) => {
      const base = imagePath(gen2)
      expect((await root.stat(`${base}/usr/local/lib/python3.15/os.py`)).ino).toBe(osPyIno)
      expect(decode((await root.readFile(`${base}${BLENDER_CONFIG_PATH}`)).bytes)).toBe(
        'ocio_profile_version: 2\n',
      )
    })
  } finally {
    await session.close()
  }
})
