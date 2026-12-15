import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { dependencies } from '../package.json'
import { buildImage } from './manifest.ts'
import {
  CATALOG_URL,
  fetchVerifiedBytes,
  fetchVerifiedCatalog,
  HOST_INTERFACE,
  RELEASE_BASE,
  RELEASE_TAG,
  selectFamilies,
  type CatalogRuntime,
} from './release-pin.ts'

const RUNTIME = '@waffle-os/runtime'
const SCOPE = '@waffle-os/'
const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable'
const RUNTIME_MAX_BYTES = 64 * 1024 * 1024

type Lock = { packages: Record<string, [string, ...unknown[]]> }

async function verifiedRuntimeArchive(
  runtime: { readonly version: string; readonly url: string; readonly sha256: string },
  lock: Lock,
  spec: string,
): Promise<void> {
  const installed = await Bun.file(join('node_modules', RUNTIME, 'package.json')).json()
  assert.equal(installed.name, RUNTIME)
  assert.equal(installed.version, runtime.version, RUNTIME)
  assert.equal(installed.waffleHostInterface, HOST_INTERFACE, RUNTIME)
  const entry = lock.packages[RUNTIME]
  assert.equal(entry?.[0], `${RUNTIME}@${spec}`)
  const bytes = await fetchVerifiedBytes(runtime.url, runtime.sha256, RUNTIME_MAX_BYTES)
  assert.equal(
    entry?.at(-1),
    'sha512-' + createHash('sha512').update(bytes).digest('base64'),
    RUNTIME,
  )
}

async function verifyRuntime(catalogRuntime: CatalogRuntime, lock: Lock, spec: string) {
  assert.equal(catalogRuntime.name, RUNTIME)
  assert.equal(catalogRuntime.waffleHostInterface, HOST_INTERFACE, RUNTIME)
  assert.equal(spec, catalogRuntime.version, RUNTIME)
  await verifiedRuntimeArchive(catalogRuntime, lock, spec)
}

async function verifyLiveHead(url: string, bytes: number, mediaType: string): Promise<void> {
  const response = await fetch(url, {
    method: 'HEAD',
    headers: { origin: 'https://os.waffleos.dev', 'accept-encoding': 'identity' },
    redirect: 'error',
  })
  assert.equal(response.status, 200, `HEAD ${url} returned ${response.status}`)
  assert.equal(response.headers.get('content-type'), mediaType, `${url}: content-type`)
  assert.equal(response.headers.get('cache-control'), IMMUTABLE_CACHE, `${url}: cache-control`)
  assert.equal(response.headers.get('content-encoding'), null, `${url}: stored content-encoding`)
  assert.equal(response.headers.get('access-control-allow-origin'), '*', `${url}: ACAO`)
  assert.equal(response.headers.get('cross-origin-resource-policy'), 'cross-origin', `${url}: CORP`)
  assert.equal(Number(response.headers.get('content-length')), bytes, `${url}: content-length`)
}

const packageDeps = Object.keys(dependencies).filter((name) => name.startsWith(SCOPE))
assert.deepEqual(packageDeps, [RUNTIME], 'Only @waffle-os/runtime may be an npm dependency')

const lock = Bun.JSONC.parse(await Bun.file('bun.lock').text()) as Lock
const resolved = Object.keys(lock.packages).filter((key) => key.includes(SCOPE))
assert.deepEqual(resolved, [RUNTIME], 'bun.lock must not contain @waffle-os program tarballs')

const catalog = await fetchVerifiedCatalog()
const families = selectFamilies(catalog)
await verifyRuntime(catalog.runtime, lock, dependencies[RUNTIME])

const image = buildImage(catalog)
assert.equal(image.host, HOST_INTERFACE)
assert.equal(image.release, RELEASE_TAG)
assert.equal(image.archiveUrl, `${RELEASE_BASE}python-stdlib.tgz`)

const probes: Promise<void>[] = [
  verifyLiveHead(image.archiveUrl, image.archive.compressedBytes, 'application/gzip'),
]
for (const unit of image.units) {
  const url = image.urls[unit.name]
  assert(
    typeof url === 'string' && url.startsWith(RELEASE_BASE) && url.endsWith('.wasm'),
    `Invalid unit URL: ${url}`,
  )
  probes.push(verifyLiveHead(url, unit.file.bytes, 'application/wasm'))
}
await Promise.all(probes)

console.log(
  `Verified ${families.length} live families (${image.units.length} programs) from ${CATALOG_URL} and runtime ${dependencies[RUNTIME]} on host interface ${HOST_INTERFACE}.`,
)
