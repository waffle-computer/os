import assert from 'node:assert/strict'
import {
  DIRECTORIES,
  Mode,
  payloadKey,
  PYTHON,
  ROOT_MOUNT,
  SKEL_MOUNT,
  validImageMountPath,
  validImagePaths,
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
  type ProgramReleaseCatalog,
  type ReleaseFetch,
} from './release-pin.ts'

const STDLIB = 'stdlib'

function registerFamilyPayloads(
  catalog: ProgramReleaseCatalog,
  family: CatalogFamily,
  payloads: Record<string, PayloadDescriptor>,
) {
  for (const payload of family.payloads) {
    if (payload.mountPath === SKEL_MOUNT) {
      assert(
        family.name === BTOP && payload.name === HOME_DEFAULTS_PAYLOAD,
        `${family.name}: unsupported ${SKEL_MOUNT} payload ${payload.name}`,
      )
      continue
    }
    assert(
      validImageMountPath(payload.mountPath),
      `${family.name}/${payload.name}: invalid image mountPath ${payload.mountPath}`,
    )
    checkPayloadArtifact(family, payload)
    const key = payloadKey(family.name, payload.name)
    const { descriptor } = payload
    payloads[key] = {
      key,
      family: family.name,
      name: payload.name,
      mountPath: payload.mountPath,
      url: catalog.assetBase + payload.filename,
      sha256: descriptor.compressedSha256,
      compressedBytes: descriptor.compressedBytes,
      tarBytes: descriptor.tarBytes,
      payloadFiles: descriptor.payloadCount,
      payloadBytes: descriptor.payloadBytes,
    }
  }
}

function collectImagePayloads(
  catalog: ProgramReleaseCatalog,
  families: readonly CatalogFamily[],
): Record<string, PayloadDescriptor> {
  const payloads: Record<string, PayloadDescriptor> = {}
  for (const family of families) {
    registerFamilyPayloads(catalog, family, payloads)
  }
  return payloads
}

function resolveFamilyPayloads(
  family: CatalogFamily,
  payloads: Readonly<Record<string, PayloadDescriptor>>,
): readonly string[] {
  const own = family.payloads
    .filter((payload) => payload.mountPath !== SKEL_MOUNT)
    .map((payload) => payloadKey(family.name, payload.name))
  const required = family.requires.map((requirement) => {
    const key = payloadKey(requirement.family, requirement.payload)
    assert(
      Object.hasOwn(payloads, key),
      `${family.name}: required payload ${key} is not an image payload`,
    )
    return key
  })
  return Array.from(new Set(own.concat(required)))
}

function appendFamilyUnits(
  catalog: ProgramReleaseCatalog,
  family: CatalogFamily,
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
  for (const program of family.programs) {
    const wasm = wasmArtifact(family, program, `${program.id}.wasm`)
    assert.equal(wasm.bytes, program.prepared.output.bytes, `${program.id}: byte mismatch`)
    assert.equal(wasm.sha256, program.prepared.output.sha256, `${program.id}: sha256 mismatch`)
    const links = program.aliases.map((alias) => ({
      path: alias,
      target: program.path,
    }))
    units.push({
      name: program.id,
      family: family.name,
      base: baseSet.has(family.name),
      file: { path: program.path, mode: Mode.Executable, ...program.prepared.output },
      links,
      payloads: unitPayloads,
      receipt: {
        ...program.prepared,
        copies: forkFiles(family, program).map((file) => catalog.assetBase + file.filename),
      },
    })
    urls[program.id] = catalog.assetBase + program.wasm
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
): Promise<Image> {
  const families = selectFamilies(catalog, selection)
  const btop = families.find((family) => family.name === BTOP)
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
