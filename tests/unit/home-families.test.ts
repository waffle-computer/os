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
  type CatalogPayload,
  type ProgramReleaseCatalog,
} from '../../scripts/release-pin.ts'
import { imagePath, PYTHON, ROOT_MOUNT, SKEL_MOUNT } from '../../src/session/catalog.ts'
import { decode, rooted } from '../../src/session/disk.ts'
import { fixture } from './fixture'
import { catalogProgram } from './fixtures/catalog-program'
import { buildTar, VALID_ENTRIES } from './fixtures/python-archive'

const BTOP_CONF = `shown_boxes = "cpu proc"
proc_mem_bytes = True
show_disks = False
show_cpu_freq = False
`
const BTOP_ARCHIVE = createDeterministicTarGz([
  { path: '.config/btop/btop.conf', bytes: Buffer.from(BTOP_CONF), mode: 0o644 },
])
const STDLIB = buildTar(VALID_ENTRIES)
const bodyOf = (program: string) => `bytes of ${program}`

function family(name: string, id = name): CatalogFamily {
  const body = bodyOf(id)
  const { program, artifacts } = catalogProgram(id, { bytes: body.length, sha256: sha256Hex(body) })
  return { name, programs: [program], artifacts, payloads: [], requires: [] }
}

function withPayload(
  plain: CatalogFamily,
  bytes: Uint8Array,
  payload: Pick<CatalogPayload, 'name' | 'mountPath'>,
  unpacked: Pick<CatalogPayload['descriptor'], 'tarBytes' | 'payloadCount' | 'payloadBytes'>,
): CatalogFamily {
  const filename = `${plain.name}-${payload.name}.tgz`
  const file = { bytes: bytes.length, sha256: sha256Hex(bytes) }
  const descriptor = { compressedBytes: file.bytes, compressedSha256: file.sha256, ...unpacked }
  return {
    ...plain,
    artifacts: plain.artifacts.concat({ filename, mediaType: GZIP_MEDIA_TYPE, ...file }),
    payloads: [{ ...payload, filename, descriptor }],
  }
}

/** `sed` is only in the shell group, `ripgrep` only in the base group and `grep` in both. */
function catalog(): ProgramReleaseCatalog {
  const { tarBytes, payloadFiles, payloadBytes } = STDLIB.descriptor
  const python = withPayload(
    family(PYTHON),
    STDLIB.compressed,
    { name: 'stdlib', mountPath: ROOT_MOUNT },
    { tarBytes, payloadCount: payloadFiles, payloadBytes },
  )
  const btop = withPayload(
    family('btop'),
    BTOP_ARCHIVE,
    { name: 'home-defaults', mountPath: SKEL_MOUNT },
    { tarBytes: 2048, payloadCount: 1, payloadBytes: BTOP_CONF.length },
  )
  return {
    schema: RELEASE_SCHEMA,
    tag: RELEASE_TAG,
    assetBase: RELEASE_BASE,
    runtime: {
      name: '@waffle-os/runtime',
      version: '0.0.213',
      url: '',
      bytes: 0,
      sha256: '',
      waffleHostInterface: HOST_INTERFACE,
    },
    baseFamilies: ['grep', 'ripgrep'],
    shellFamilies: ['findutils', 'grep', 'sed'],
    families: [
      btop,
      family('file'),
      family('findutils', 'find'),
      family('grep'),
      family('hostctl'),
      family('init'),
      family('jq'),
      python,
      family('ripgrep', 'rg'),
      family('sed'),
    ],
  }
}

async function newHome() {
  const image = await buildImage(
    catalog(),
    undefined,
    async () => new Response(new Uint8Array(BTOP_ARCHIVE)),
  )
  const urls = Object.fromEntries(
    image.units.map(({ name }) => [name, `data:application/wasm,${encodeURI(bodyOf(name))}`]),
  )
  const payloads = Object.fromEntries(
    Object.entries(image.payloads).map(([key, payload]) => [
      key,
      { ...payload, url: STDLIB.dataUrl },
    ]),
  )
  return { image, ...fixture({ ...image, urls, payloads }) }
}

test('a new home has the families of both groups, each once, and its own', async () => {
  const { image, session, disk } = await newHome()
  expect(image.units.map((unit) => unit.family)).toEqual([
    'grep',
    'ripgrep',
    'findutils',
    'sed',
    'init',
    'hostctl',
    'jq',
    PYTHON,
    'btop',
  ])

  await session.open()
  await session.installProgram('base')
  const list = session.listPrograms()
  const { generation } = await session.status()
  for (const name of ['sed', 'grep', 'find', 'rg']) {
    expect(list.find((program) => program.name === name)?.state.kind, name).toBe('installed')
    const bytes = await rooted(await disk, (root) =>
      root.readFile(`${imagePath(generation)}/usr/bin/${name}`, { maxBytes: 64 }),
    )
    expect(decode(bytes.bytes)).toBe(bodyOf(name))
  }
  await session.close()
})
