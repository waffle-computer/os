import assert from 'node:assert/strict'
import {
  DIRECTORIES,
  FASTFETCH,
  FASTFETCH_CONFIG_KEY,
  FASTFETCH_PROGRAM_PATH,
  Mode,
  payloadKey,
  PYTHON,
  ROOT_MOUNT,
  SKEL_MOUNT,
  validImagePaths,
  validPayloadPlacement,
  type Image,
  type PayloadDescriptor,
  type Unit,
} from '../src/session/catalog.ts'
import { BTOP, buildHomeDefault, HOME_DEFAULTS_PAYLOAD } from './home-defaults.ts'
import {
  checkPayloadArtifact,
  fetchVerifiedCatalog,
  forkFiles,
  groupedFamilies,
  selectFamilies,
  sha256Hex,
  wasmArtifact,
  type CatalogFamily,
  type CatalogProgram,
  validateSelectedRequirements,
  type ProgramReleaseCatalog,
  type ReleaseFetch,
} from './release-pin.ts'

export interface PrivateFamily extends Pick<CatalogFamily, 'name' | 'payloads' | 'requires'> {
  readonly onDemand: true
  readonly programs: readonly ImageProgram[]
}

type Family = CatalogFamily | PrivateFamily
export interface ImageProgram extends Pick<CatalogProgram, 'id' | 'path' | 'aliases' | 'prepared'> {
  readonly url: string
}

const STDLIB = 'stdlib'
const WASI_PREVIEW_1 = 'wasm32-wasip1'
const FASTFETCH_TAR_BYTES = 7680
const FASTFETCH_MEMBER = {
  bytes: 6112,
  sha256: 'fa5c0c70bbe0b4a1ccafc08e7ca993757efc2c8968e79c4968808578b8ad2e4b',
} as const

function checkFastfetch(family: Family) {
  if (family.name !== FASTFETCH) {
    const claimsProgram = family.programs.some(
      (program) =>
        program.id === FASTFETCH ||
        program.path === FASTFETCH_PROGRAM_PATH ||
        program.aliases.includes(FASTFETCH_PROGRAM_PATH),
    )
    assert(!claimsProgram, `${family.name}: cannot supply ${FASTFETCH}`)
    return
  }
  assert(!('onDemand' in family))
  const [program] = family.programs
  assert(program && family.programs.length === 1, 'Expected exactly one fastfetch program')
  assert.equal(program.id, FASTFETCH)
  assert.equal(program.path, FASTFETCH_PROGRAM_PATH)
  assert.equal(program.wasm, FASTFETCH + '.wasm')
  assert.equal(program.target, WASI_PREVIEW_1)
  assert.equal(program.aliases.length, 0, 'Unexpected fastfetch alias')
  assert.equal(family.requires.length, 0, 'Unexpected fastfetch dependency')
  assert.equal(family.payloads.length, 1, 'Expected exactly one fastfetch payload')
  assert.equal(family.payloads[0]!.descriptor.tarBytes, FASTFETCH_TAR_BYTES, 'Fastfetch tar size')
}

function registerFamilyPayloads(
  catalog: ProgramReleaseCatalog,
  family: Family,
  payloads: Record<string, PayloadDescriptor>,
) {
  checkFastfetch(family)
  for (const payload of family.payloads) {
    if (payload.mountPath === SKEL_MOUNT) {
      assert(
        family.name === BTOP && payload.name === HOME_DEFAULTS_PAYLOAD,
        `${family.name}: unsupported ${SKEL_MOUNT} payload ${payload.name}`,
      )
      continue
    }
    const local = 'onDemand' in family
    if (!local) checkPayloadArtifact(family, payload)
    const key = payloadKey(family.name, payload.name)
    const { descriptor } = payload
    const entry: PayloadDescriptor = {
      key,
      family: family.name,
      name: payload.name,
      mountPath: payload.mountPath,
      url: local ? payload.filename : catalog.assetBase + payload.filename,
      sha256: descriptor.compressedSha256,
      compressedBytes: descriptor.compressedBytes,
      tarBytes: descriptor.tarBytes,
      payloadFiles: descriptor.payloadCount,
      payloadBytes: descriptor.payloadBytes,
      ...(family.name === FASTFETCH && { approvedMember: FASTFETCH_MEMBER }),
    }
    assert(validPayloadPlacement(entry), `${key}: invalid image payload at ${payload.mountPath}`)
    assert(!Object.hasOwn(payloads, key), `Duplicate payload ${key}`)
    payloads[key] = entry
  }
}

function collectImagePayloads(
  catalog: ProgramReleaseCatalog,
  families: readonly Family[],
): Record<string, PayloadDescriptor> {
  const payloads: Record<string, PayloadDescriptor> = {}
  for (const family of families) {
    registerFamilyPayloads(catalog, family, payloads)
  }
  return payloads
}

function resolveFamilyPayloads(
  family: Family,
  payloads: Readonly<Record<string, PayloadDescriptor>>,
): readonly string[] {
  const own = family.payloads
    .filter((payload) => payload.mountPath !== SKEL_MOUNT)
    .map((payload) => payloadKey(family.name, payload.name))
  const required = family.requires.map((requirement) => {
    const key = payloadKey(requirement.family, requirement.payload)
    assert.notEqual(key, FASTFETCH_CONFIG_KEY, `${family.name}: cannot require ${key}`)
    assert(
      Object.hasOwn(payloads, key),
      `${family.name}: required payload ${key} is not an image payload`,
    )
    return key
  })
  return Array.from(new Set(own.concat(required)))
}

function imagePrograms(catalog: ProgramReleaseCatalog, family: Family): readonly ImageProgram[] {
  if ('onDemand' in family) return family.programs
  return family.programs.map((program) => {
    const wasm = wasmArtifact(family, program, `${program.id}.wasm`)
    assert.equal(wasm.bytes, program.prepared.output.bytes, `${program.id}: byte mismatch`)
    assert.equal(wasm.sha256, program.prepared.output.sha256, `${program.id}: sha256 mismatch`)
    const copies = forkFiles(family, program).map((file) => catalog.assetBase + file.filename)
    return {
      ...program,
      url: catalog.assetBase + program.wasm,
      prepared: { ...program.prepared, copies },
    }
  })
}

function appendFamilyUnits(
  catalog: ProgramReleaseCatalog,
  family: Family,
  unitPayloads: readonly string[],
  baseSet: ReadonlySet<string>,
  units: Unit[],
  urls: Record<string, string>,
) {
  if (family.name === PYTHON) {
    assert.equal(family.programs.length, 1, 'Expected exactly one python program')
    const stdlib = family.payloads.find((payload) => payload.name === STDLIB)
    assert(stdlib, 'python: missing required stdlib payload')
    assert.equal(stdlib.mountPath, ROOT_MOUNT, 'stdlib mount path')
  }
  for (const program of imagePrograms(catalog, family)) {
    const links = program.aliases.map((alias) => ({
      path: alias,
      target: program.path,
    }))
    units.push({
      name: program.id,
      family: family.name,
      base: baseSet.has(family.name),
      ...('onDemand' in family && { onDemand: true as const }),
      file: { path: program.path, mode: Mode.Executable, ...program.prepared.output },
      links,
      payloads: unitPayloads,
      receipt: program.prepared,
    })
    urls[program.id] = program.url
  }
}

function checkMountPaths(
  units: readonly Unit[],
  payloads: Readonly<Record<string, PayloadDescriptor>>,
) {
  const claimed = units
    .map((unit) => unit.file.path)
    .concat(units.flatMap((unit) => unit.links.map((link) => link.path)))
  for (const descriptor of Object.values(payloads)) {
    if (descriptor.mountPath === ROOT_MOUNT) continue
    for (const path of claimed) {
      assert(
        path !== descriptor.mountPath && !descriptor.mountPath.startsWith(path + '/'),
        `Payload ${descriptor.key} mountPath ${descriptor.mountPath} collides with ${path}`,
      )
    }
  }
}

export async function buildImage(
  catalog: ProgramReleaseCatalog,
  selection?: readonly string[],
  fetchImpl?: ReleaseFetch,
  additions: readonly PrivateFamily[] = [],
): Promise<Image> {
  const selected = selectFamilies(catalog, selection)
  const btop = selected.find((family) => family.name === BTOP)
  const names = new Set(catalog.families.map((family) => family.name))
  for (const family of additions) {
    assert(!names.has(family.name), 'Duplicate family ' + family.name)
    names.add(family.name)
  }
  const release: readonly Family[] = selected
  const families = release.concat(additions)
  if (additions.length) validateSelectedRequirements(families)
  const payloads = collectImagePayloads(catalog, families)
  const units: Unit[] = []
  const urls: Record<string, string> = {}
  const baseSet = groupedFamilies(catalog)
  for (const family of families) {
    const unitPayloads = resolveFamilyPayloads(family, payloads)
    appendFamilyUnits(catalog, family, unitPayloads, baseSet, units, urls)
  }
  assert.equal(Object.keys(urls).length, units.length)
  assert(
    validImagePaths(
      units.map((unit) => unit.file),
      units.flatMap((unit) => unit.links),
    ),
    'Invalid or conflicting image paths',
  )
  checkMountPaths(units, payloads)
  const payloadContent = Object.fromEntries(
    Object.entries(payloads).map(([key, { url: _url, ...descriptor }]) => [key, descriptor]),
  )
  const content = {
    release: catalog.tag,
    host: catalog.runtime.waffleHostInterface,
    units,
    directories: DIRECTORIES,
    dataMode: Mode.Data,
    payloads: payloadContent,
  }
  // Delivery URLs can change without replacing a saved generation.
  const id = sha256Hex(
    JSON.stringify(content, (key, value) => (key === 'copies' ? undefined : value)),
  )
  const image: Image = { ...content, id, payloads, urls }
  if (!btop) return image
  const homeDefault = await buildHomeDefault(catalog, btop, fetchImpl)
  return { ...image, homeDefault }
}

export async function manifest(): Promise<Image> {
  return buildImage(await fetchVerifiedCatalog())
}

if (import.meta.main) console.log(JSON.stringify(await manifest()))
