import assert from 'node:assert/strict'
import { posix } from 'node:path'
import {
  Link,
  Mode,
  PYTHON,
  DIRECTORIES,
  TREES,
  type Image,
  type Unit,
} from '../src/session/catalog.ts'
import { BTOP, buildHomeDefault } from './home-defaults.ts'
import {
  checkPayloadArtifact,
  fetchVerifiedCatalog,
  requireArtifact,
  selectFamilies,
  sha256Hex,
  type ReleaseFetch,
  type CatalogFamily,
  type CatalogPayload,
  type ProgramReleaseCatalog,
} from './release-pin.ts'

const STDLIB = 'stdlib'

/** The session unpacks one archive, Python's standard library, at the root. */
function requireStdlib(family: CatalogFamily): CatalogPayload {
  const [stdlib, ...others] = family.payloads
  assert(stdlib?.name === STDLIB && others.length === 0, `${family.name}: expected only ${STDLIB}`)
  assert.equal(stdlib.mountPath, '/', `${STDLIB} mount path`)
  return stdlib
}

function buildPythonUnit(
  catalog: ProgramReleaseCatalog,
  family: CatalogFamily,
): {
  readonly unit: Unit
  readonly url: string
  readonly archive: Image['archive']
  readonly archiveUrl: string
} {
  assert.equal(family.programs.length, 1, 'Expected exactly one python program')
  const program = family.programs[0]!
  const { argv0 } = program
  assert(argv0, 'Catalog python program missing argv0')
  const wasm = requireArtifact(family, program.wasm)
  const stdlib = requireStdlib(family)
  checkPayloadArtifact(family, stdlib)
  const { filename, descriptor } = stdlib
  assert.equal(wasm.bytes, program.prepared.output.bytes, 'python.wasm byte mismatch')
  assert.equal(wasm.sha256, program.prepared.output.sha256, 'python.wasm sha256 mismatch')
  const file = { path: argv0, mode: Mode.Executable, ...program.prepared.output }
  const links = [program.path]
    .concat(program.aliases)
    .map((path) => ({ path, kind: Link.Symbolic, target: file.path }))
  return {
    unit: { name: PYTHON, family: PYTHON, base: false, file, links, receipt: program.prepared },
    url: catalog.assetBase + program.wasm,
    archive: {
      argv0,
      sha256: descriptor.compressedSha256,
      compressedBytes: descriptor.compressedBytes,
      tarBytes: descriptor.tarBytes,
      payloadFiles: descriptor.payloadCount,
      payloadBytes: descriptor.payloadBytes,
    },
    archiveUrl: catalog.assetBase + filename,
  }
}

// Program paths and aliases must stay inside generation trees, disjoint from home.
function checkTargets(units: readonly Unit[]) {
  const targets = new Set<string>()
  for (const unit of units) {
    for (const path of [unit.file.path].concat(unit.links.map((link) => link.path))) {
      assert.equal(posix.normalize(path), path, `Non-canonical image path ${path}`)
      assert(
        TREES.some((tree) => path.startsWith('/' + tree + '/')),
        `Invalid image path ${path}`,
      )
      assert(!targets.has(path), `Conflicting image target ${path}`)
      targets.add(path)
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
  const units: Unit[] = []
  const urls: Record<string, string> = {}
  const baseSet = new Set(catalog.baseFamilies)
  let archive: Image['archive'] | undefined
  let archiveUrl: string | undefined
  for (const family of families) {
    assert.equal(family.requires.length, 0, `${family.name}: no support for another family's files`)
    if (family.name === PYTHON) {
      const python = buildPythonUnit(catalog, family)
      units.push(python.unit)
      urls[PYTHON] = python.url
      archive = python.archive
      archiveUrl = python.archiveUrl
      continue
    }
    if (family !== btop)
      assert.equal(family.payloads.length, 0, `${family.name}: no support for payloads`)
    for (const program of family.programs) {
      const wasm = requireArtifact(family, program.wasm)
      assert.equal(wasm.bytes, program.prepared.output.bytes, `${program.id}: byte mismatch`)
      assert.equal(wasm.sha256, program.prepared.output.sha256, `${program.id}: sha256 mismatch`)
      const links = program.aliases.map((alias) => ({
        path: alias,
        kind: Link.Hard,
        target: program.path,
      }))
      units.push({
        name: program.id,
        family: family.name,
        base: baseSet.has(family.name),
        file: { path: program.path, mode: Mode.Executable, ...program.prepared.output },
        links,
        receipt: program.prepared,
      })
      urls[program.id] = catalog.assetBase + program.wasm
    }
  }
  assert(archive && archiveUrl, 'Catalog missing python family')
  assert.equal(Object.keys(urls).length, units.length)
  checkTargets(units)
  const content = {
    release: catalog.tag,
    host: catalog.runtime.waffleHostInterface,
    units,
    archive,
    directories: DIRECTORIES,
    dataMode: Mode.Data,
  }
  const image = { ...content, id: sha256Hex(JSON.stringify(content)), archiveUrl, urls }
  if (!btop) return image
  const homeDefault = await buildHomeDefault(catalog, btop, fetchImpl)
  return { ...image, homeDefault }
}

export async function manifest(): Promise<Image> {
  return buildImage(await fetchVerifiedCatalog())
}

if (import.meta.main) console.log(JSON.stringify(await manifest()))
