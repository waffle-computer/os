import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import type { PreparedReceipt } from '@waffle-os/runtime/programs'

export const RELEASE_SCHEMA = 'waffle-program-release/4'
export const RELEASE_TAG = 'programs-v0.0.34'
export const RELEASE_ORIGIN = 'https://packages.waffleos.dev'
export const RELEASE_BASE = `${RELEASE_ORIGIN}/v1/program-releases/${RELEASE_TAG}/`
export const CATALOG_URL = `${RELEASE_BASE}catalog.json`
export const CATALOG_SHA256 = '06e6315570c6109362685526e35afbf1a000c2a4c97d1ac68b0da6484c5d92fb'
export const HOST_INTERFACE = 8
export const CATALOG_MAX_BYTES = 16 * 1024 * 1024

export const SELECTED_FAMILIES = [
  'coreutils',
  'findutils',
  'grep',
  'ripgrep',
  'sed',
  'diffutils',
  'jq',
  'tar',
  'python',
] as const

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

export interface CatalogProgram {
  readonly id: string
  readonly target: string
  readonly path: string
  readonly aliases: readonly string[]
  readonly argv0?: string
  readonly wasm: string
  readonly prepared: PreparedReceipt
}

export interface CatalogPythonDescriptor {
  readonly revision: string
  readonly argv0: string
  readonly compressedBytes: number
  readonly compressedSha256: string
  readonly tarBytes: number
  readonly payloadCount: number
  readonly payloadBytes: number
}

export interface CatalogFamily {
  readonly name: string
  readonly programs: readonly CatalogProgram[]
  readonly artifacts: readonly CatalogArtifact[]
  readonly python?: {
    readonly producer: string
    readonly stdlib: string
    readonly descriptor: CatalogPythonDescriptor
  }
}

export interface ProgramReleaseCatalog {
  readonly schema: string
  readonly tag: string
  readonly assetBase: string
  readonly runtime: CatalogRuntime
  readonly baseFamilies: readonly string[]
  readonly families: readonly CatalogFamily[]
}

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export async function readBoundedBytes(
  response: Response,
  maxBytes: number,
  label: string,
): Promise<Uint8Array> {
  assert(response.ok && response.body, `${label} returned ${response.status}`)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      total += part.value.byteLength
      if (total > maxBytes) {
        const overflow = new Error(`${label} exceeded ${maxBytes} bytes`)
        await reader.cancel(overflow).catch(() => {})
        throw overflow
      }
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
  fetchImpl: typeof fetch = fetch,
): Promise<Uint8Array> {
  const response = await fetchImpl(url, { redirect: 'error' })
  const bytes = await readBoundedBytes(response, maxBytes, url)
  assert.equal(sha256Hex(bytes), expectedSha256, `SHA-256 mismatch for ${url}`)
  return bytes
}

export async function fetchVerifiedCatalog(
  options: {
    readonly url?: string
    readonly sha256?: string
    readonly fetchImpl?: typeof fetch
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

export function selectFamilies(catalog: ProgramReleaseCatalog): readonly CatalogFamily[] {
  const byName = new Map(catalog.families.map((family) => [family.name, family]))
  return SELECTED_FAMILIES.map((name) => {
    const family = byName.get(name)
    assert(family, `Catalog missing required family ${name}`)
    return family
  })
}
