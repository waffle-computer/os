import assert from 'node:assert/strict'
import { Link, Mode, PYTHON, DIRECTORIES, type Image, type Unit } from '../src/session/catalog.ts'
import {
  fetchVerifiedCatalog,
  selectFamilies,
  sha256Hex,
  type CatalogArtifact,
  type CatalogFamily,
  type CatalogPayload,
  type ProgramReleaseCatalog,
} from './release-pin.ts'

function requireArtifact(family: CatalogFamily, filename: string): CatalogArtifact {
  const entry = family.artifacts.find((artifact) => artifact.filename === filename)
  assert(entry, `${family.name}: missing artifact ${filename}`)
  return entry
}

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
  const { filename, descriptor } = requireStdlib(family)
  const stdlib = requireArtifact(family, filename)
  assert.equal(wasm.bytes, program.prepared.output.bytes, 'python.wasm byte mismatch')
  assert.equal(wasm.sha256, program.prepared.output.sha256, 'python.wasm sha256 mismatch')
  assert.equal(stdlib.bytes, descriptor.compressedBytes, 'python-stdlib byte mismatch')
  assert.equal(stdlib.sha256, descriptor.compressedSha256, 'python-stdlib sha256 mismatch')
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

export function buildImage(catalog: ProgramReleaseCatalog): Image {
  const units: Unit[] = []
  const urls: Record<string, string> = {}
  const baseSet = new Set(catalog.baseFamilies)
  let archive: Image['archive'] | undefined
  let archiveUrl: string | undefined
  for (const family of selectFamilies(catalog)) {
    assert.equal(family.requires.length, 0, `${family.name}: no support for another family's files`)
    if (family.name === PYTHON) {
      const python = buildPythonUnit(catalog, family)
      units.push(python.unit)
      urls[PYTHON] = python.url
      archive = python.archive
      archiveUrl = python.archiveUrl
      continue
    }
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
  const content = {
    release: catalog.tag,
    host: catalog.runtime.waffleHostInterface,
    units,
    archive,
    directories: DIRECTORIES,
    dataMode: Mode.Data,
  }
  return { ...content, id: sha256Hex(JSON.stringify(content)), archiveUrl, urls }
}

export async function manifest(): Promise<Image> {
  return buildImage(await fetchVerifiedCatalog())
}

if (import.meta.main) console.log(JSON.stringify(await manifest()))
