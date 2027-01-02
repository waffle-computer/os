import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import type { PreparedReceipt } from '@waffle-os/runtime/programs'
import { isCanonicalMountPath, PAYLOAD_NAME_PATTERN, payloadKey } from '../src/session/catalog.ts'

export const RELEASE_SCHEMA = 'waffle-program-release/7'
export const RELEASE_TAG = 'programs-v0.0.46'
export const RELEASE_ORIGIN = 'https://packages.waffleos.dev'
export const RELEASE_BASE = `${RELEASE_ORIGIN}/v1/program-releases/${RELEASE_TAG}/`
export const CATALOG_URL = `${RELEASE_BASE}catalog.json`
export const CATALOG_SHA256 = 'e935ccff23b59f970c12fc0becc401ac271c388539e390d5f1ad53e7d529b6b8'
export const HOST_INTERFACE = 11
export const CATALOG_MAX_BYTES = 16 * 1024 * 1024

/** What a home has beside the groups of the release. */
const OWN_FAMILIES = ['init', 'hostctl', 'jq', 'python', 'btop'] as const

export const GZIP_MEDIA_TYPE = 'application/gzip'
export type ReleaseFetch = (url: string, init: RequestInit) => Promise<Response>

export interface CatalogRuntime {
  readonly name: string
  readonly version: string
  readonly url: string
  readonly bytes: number
  readonly sha256: string
  readonly waffleHostInterface: number
}

export interface CatalogArtifact {
  readonly filename: string
  readonly bytes: number
  readonly sha256: string
  readonly mediaType: string
  readonly path?: string
}

/** A WebAssembly file of a release. All three names are artifacts of the program's family. */
export interface CatalogWasmFile {
  readonly wasm: string
  readonly gzip: string
  readonly brotli: string
}

export interface CatalogProgram extends CatalogWasmFile {
  readonly id: string
  readonly target: string
  readonly path: string
  readonly aliases: readonly string[]
  /** What a process continues in after `fork`: the usual functions first, then the rest. */
  readonly copies: readonly CatalogWasmFile[]
  readonly prepared: PreparedReceipt
}

export interface CatalogPayloadDescriptor {
  readonly compressedBytes: number
  readonly compressedSha256: string
  readonly tarBytes: number
  readonly payloadCount: number
  readonly payloadBytes: number
}

/** A gzipped tar of files that a family's programs read, unpacked below `mountPath`. */
export interface CatalogPayload {
  readonly name: string
  readonly filename: string
  readonly mountPath: string
  readonly descriptor: CatalogPayloadDescriptor
}

/** A payload of another family that this family's programs read. */
export interface CatalogRequirement {
  readonly family: string
  readonly payload: string
}

export interface CatalogFamily {
  readonly name: string
  readonly programs: readonly CatalogProgram[]
  readonly artifacts: readonly CatalogArtifact[]
  readonly payloads: readonly CatalogPayload[]
  readonly requires: readonly CatalogRequirement[]
}

export interface ProgramReleaseCatalog {
  readonly schema: string
  readonly tag: string
  readonly assetBase: string
  readonly runtime: CatalogRuntime
  readonly baseFamilies: readonly string[]
  /** What people and scripts expect of a Unix shell. A family can be in both groups. */
  readonly shellFamilies: readonly string[]
  readonly families: readonly CatalogFamily[]
}

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export async function readBoundedBytes(
  response: Response,
  maxBytes: number,
  label: string,
): Promise<Uint8Array<ArrayBuffer>> {
  assert(response.ok && response.body, `${label} returned ${response.status}`)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      total += part.value.byteLength
      if (total > maxBytes) throw new Error(`${label} exceeded ${maxBytes} bytes`)
      chunks.push(part.value)
    }
  } catch (error) {
    await reader.cancel(error).catch(() => {})
    throw error
  } finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

export async function fetchVerifiedBytes(
  url: string,
  expectedSha256: string,
  maxBytes: number,
  fetchImpl: ReleaseFetch = fetch,
): Promise<Uint8Array<ArrayBuffer>> {
  const response = await fetchImpl(url, { redirect: 'error' })
  const bytes = await readBoundedBytes(response, maxBytes, url)
  assert.equal(sha256Hex(bytes), expectedSha256, `SHA-256 mismatch for ${url}`)
  return bytes
}

export async function fetchVerifiedCatalog(
  options: {
    readonly url?: string
    readonly sha256?: string
    readonly fetchImpl?: ReleaseFetch
  } = {},
): Promise<ProgramReleaseCatalog> {
  const url = options.url ?? CATALOG_URL
  const expectedSha256 = options.sha256 ?? CATALOG_SHA256
  const bytes = await fetchVerifiedBytes(url, expectedSha256, CATALOG_MAX_BYTES, options.fetchImpl)
  const catalog = JSON.parse(new TextDecoder().decode(bytes)) as ProgramReleaseCatalog
  assert.equal(catalog.schema, RELEASE_SCHEMA, 'Unexpected catalog schema')
  assert.equal(catalog.tag, RELEASE_TAG, 'Unexpected catalog tag')
  assert.equal(catalog.assetBase, RELEASE_BASE, 'Unexpected catalog assetBase')
  assert.equal(catalog.runtime.waffleHostInterface, HOST_INTERFACE, 'Unexpected host interface')
  return catalog
}

/** The families of both groups, each once. `pkg install base` asks for these. */
export function groupedFamilies(catalog: ProgramReleaseCatalog): ReadonlySet<string> {
  return new Set(catalog.baseFamilies.concat(catalog.shellFamilies))
}

/** The families that a home gets. */
export function homeFamilies(catalog: ProgramReleaseCatalog): readonly string[] {
  return Array.from(new Set(Array.from(groupedFamilies(catalog)).concat(OWN_FAMILIES)))
}

const TAR_BLOCK_BYTES = 512
const TAR_MIN_BYTES = TAR_BLOCK_BYTES * 2
const SHA256_PATTERN = /^[0-9a-f]{64}$/

function unique(seen: Set<string>, name: string, label: string) {
  assert(!seen.has(name), `Duplicate ${label} ${name}`)
  seen.add(name)
}

function validateFamilyCatalog(
  family: CatalogFamily,
  byName: Map<string, CatalogFamily>,
  artifacts: Set<string>,
  payloadFiles: Set<string>,
) {
  assert(PAYLOAD_NAME_PATTERN.test(family.name), `Invalid family name ${family.name}`)
  assert(!byName.has(family.name), `Duplicate family ${family.name}`)
  byName.set(family.name, family)
  const payloads = new Set<string>()
  for (const payload of family.payloads) {
    assert(
      PAYLOAD_NAME_PATTERN.test(payload.name),
      `${family.name}: invalid payload name ${payload.name}`,
    )
    assert(
      isCanonicalMountPath(payload.mountPath),
      `${family.name}/${payload.name}: invalid mountPath ${payload.mountPath}`,
    )
    assert.equal(
      payload.filename,
      `${family.name}-${payload.name}.tgz`,
      `${family.name}/${payload.name}: unexpected filename ${payload.filename}`,
    )
    unique(payloads, payload.name, `${family.name} payload`)
    unique(payloadFiles, payload.filename, 'payload filename')
  }
  for (const artifact of family.artifacts) unique(artifacts, artifact.filename, 'artifact')
}

export function validateSelectedRequirements(
  selected: readonly Pick<CatalogFamily, 'name' | 'payloads' | 'requires'>[],
) {
  const byName = new Map(selected.map((family) => [family.name, family]))
  for (const family of selected) {
    const seen = new Set<string>()
    for (const requirement of family.requires) {
      assert(
        PAYLOAD_NAME_PATTERN.test(requirement.payload),
        `${family.name}: invalid required payload name ${requirement.payload}`,
      )
      assert(
        requirement.family !== family.name,
        `${family.name}: cannot require its own payload ${requirement.payload}`,
      )
      const key = payloadKey(requirement.family, requirement.payload)
      unique(seen, key, `${family.name} requirement`)
      const provider = byName.get(requirement.family)
      assert(provider, `${family.name}: requires unselected family ${requirement.family}`)
      assert(
        provider.payloads.some((payload) => payload.name === requirement.payload),
        `${family.name}: requires undeclared payload ${key}`,
      )
    }
  }
}

export function selectFamilies(
  catalog: ProgramReleaseCatalog,
  selection: readonly string[] = homeFamilies(catalog),
): readonly CatalogFamily[] {
  const byName = new Map<string, CatalogFamily>()
  const artifacts = new Set<string>()
  const payloadFiles = new Set<string>()
  for (const family of catalog.families) {
    validateFamilyCatalog(family, byName, artifacts, payloadFiles)
  }
  assert.equal(new Set(selection).size, selection.length, 'Duplicate selected family')
  const selected = selection.map((name) => {
    const family = byName.get(name)
    assert(family, `Catalog missing required family ${name}`)
    return family
  })
  validateSelectedRequirements(selected)
  return selected
}

export function requireArtifact(family: CatalogFamily, filename: string): CatalogArtifact {
  const entry = family.artifacts.find((artifact) => artifact.filename === filename)
  assert(entry, `${family.name}: missing artifact ${filename}`)
  return entry
}

const COPY_SUFFIXES = ['.fork.wasm', '.fork-rest.wasm']
export const WASM_MEDIA_TYPE = 'application/wasm'
export const BROTLI_MEDIA_TYPE = 'application/octet-stream'

/** The names a release gives a WebAssembly file and its compressed forms. */
export function wasmFile(wasm: string): CatalogWasmFile {
  return { wasm, gzip: `${wasm}.gz`, brotli: `${wasm}.br` }
}

function checkedArtifact(family: CatalogFamily, filename: string, mediaType: string) {
  const file = requireArtifact(family, filename)
  assert.equal(file.mediaType, mediaType, `${filename} media type`)
  assert(Number.isSafeInteger(file.bytes) && file.bytes > 0, `${filename} invalid size`)
  assert(SHA256_PATTERN.test(file.sha256), `${filename} invalid sha256`)
  return file
}

/** Checks a file record against the name it must have, and returns its uncompressed artifact. */
export function wasmArtifact(
  family: CatalogFamily,
  { wasm, gzip, brotli }: CatalogWasmFile,
  name: string,
): CatalogArtifact {
  assert.deepEqual({ wasm, gzip, brotli }, wasmFile(name), `${name}: unexpected file record`)
  checkedArtifact(family, gzip, GZIP_MEDIA_TYPE)
  checkedArtifact(family, brotli, BROTLI_MEDIA_TYPE)
  return checkedArtifact(family, wasm, WASM_MEDIA_TYPE)
}

/** The kernel checks each download against the digest embedded in the packed program. */
export function forkFiles(family: CatalogFamily, program: CatalogProgram): CatalogArtifact[] {
  const { id, copies, prepared } = program
  assert(!Object.hasOwn(prepared, 'copies'), `${id}: unexpected addresses in receipt`)
  assert(Array.isArray(copies) && copies.length <= COPY_SUFFIXES.length, `${id}: invalid copies`)
  return copies.map((file, index) => wasmArtifact(family, file, id + COPY_SUFFIXES[index]))
}

export function checkPayloadArtifact(family: CatalogFamily, payload: CatalogPayload) {
  const { filename, descriptor } = payload
  assert.equal(filename, `${family.name}-${payload.name}.tgz`, `${filename} naming`)
  const artifact = requireArtifact(family, filename)
  assert.equal(artifact.mediaType, GZIP_MEDIA_TYPE, `${filename} media type`)
  assert(Number.isSafeInteger(artifact.bytes) && artifact.bytes > 0, `${filename} invalid size`)
  assert(SHA256_PATTERN.test(descriptor.compressedSha256), `${filename} invalid sha256`)
  assert.equal(artifact.bytes, descriptor.compressedBytes, `${filename} byte mismatch`)
  assert.equal(artifact.sha256, descriptor.compressedSha256, `${filename} sha256 mismatch`)
  assert(
    Number.isSafeInteger(descriptor.tarBytes) &&
      descriptor.tarBytes >= TAR_MIN_BYTES &&
      descriptor.tarBytes % TAR_BLOCK_BYTES === 0,
    `${filename} invalid tarBytes`,
  )
  assert(
    Number.isSafeInteger(descriptor.payloadCount) && descriptor.payloadCount > 0,
    `${filename} invalid payloadCount`,
  )
  assert(
    Number.isSafeInteger(descriptor.payloadBytes) && descriptor.payloadBytes > 0,
    `${filename} invalid payloadBytes`,
  )
}
