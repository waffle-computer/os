import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { dependencies } from '../package.json'
import { BootFamily, payloadKey, SKEL_MOUNT, type Alias } from '../src/session/catalog.ts'
import { DesktopProgram } from '../src/session/desktop-command.ts'
import { HostCommand } from '../src/session/host-commands.ts'
import { buildImage } from './manifest.ts'
import {
  CATALOG_URL,
  fetchVerifiedBytes,
  fetchVerifiedCatalog,
  GZIP_MEDIA_TYPE,
  forkFiles,
  WASM_MEDIA_TYPE,
  HOST_INTERFACE,
  RELEASE_BASE,
  RELEASE_TAG,
  selectFamilies,
  type CatalogRuntime,
} from './release-pin.ts'

const RUNTIME_OVERRIDE = {
  version: '0.0.215',
  sha256: 'ee063657619186fd868e04c3dd852857ba104b07919a1b0d15cc020ccb1e3502',
} as const
const RUNTIME = '@waffle-os/runtime'
const PAGE_PACKAGES = ['@waffle-os/prompt', RUNTIME]
const SCOPE = '@waffle-os/'
const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable'
const RUNTIME_MAX_BYTES = 64 * 1024 * 1024

type Lock = { packages: Record<string, [string, ...unknown[]]> }

function parseSemver(version: string): readonly [number, number, number] {
  const parts = version.split('.').map(Number)
  assert.equal(parts.length, 3, `Invalid semver: ${version}`)
  for (const part of parts) {
    assert(Number.isInteger(part) && part >= 0, `Invalid semver: ${version}`)
  }
  return [parts[0]!, parts[1]!, parts[2]!]
}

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
  if (spec === catalogRuntime.version) {
    await verifiedRuntimeArchive(catalogRuntime, lock, spec)
    return
  }
  assert.equal(spec, RUNTIME_OVERRIDE.version, RUNTIME)
  const [catMaj, catMin, catPatch] = parseSemver(catalogRuntime.version)
  const [specMaj, specMin, specPatch] = parseSemver(spec)
  assert.equal(specMaj, catMaj, RUNTIME)
  assert.equal(specMin, catMin, RUNTIME)
  assert(specPatch >= catPatch, `${RUNTIME}@${spec} older than catalog ${catalogRuntime.version}`)
  const url = `https://registry.npmjs.org/${RUNTIME}/-/runtime-${spec}.tgz`
  await verifiedRuntimeArchive({ version: spec, url, sha256: RUNTIME_OVERRIDE.sha256 }, lock, spec)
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
assert.deepEqual(packageDeps, PAGE_PACKAGES, 'Only the prompt and runtime belong in the page')

const lock = Bun.JSONC.parse(await Bun.file('bun.lock').text()) as Lock
const resolved = Object.keys(lock.packages).filter((key) => key.includes(SCOPE))
assert.deepEqual(resolved, PAGE_PACKAGES, 'bun.lock must not contain @waffle-os program tarballs')

const catalog = await fetchVerifiedCatalog()
const families = selectFamilies(catalog)
await verifyRuntime(catalog.runtime, lock, dependencies[RUNTIME])

const image = await buildImage(catalog)
assert.equal(image.host, HOST_INTERFACE)
assert.equal(image.release, RELEASE_TAG)
const hostctl = image.units.find((unit) => unit.name === BootFamily.Hostctl)
assert(hostctl, 'Host commands require hostctl')
const commands: readonly string[] = Object.values(HostCommand)
const aliases = commands.concat(Object.values(DesktopProgram))
for (const name of aliases) {
  const link: Alias | undefined = hostctl.links.find(({ path }) => path === '/usr/bin/' + name)
  assert.equal(link?.target, hostctl.file.path, 'Missing hostctl alias for ' + name)
}

const expectedPayloads = new Map(
  families.flatMap((family) =>
    family.payloads
      .filter((payload) => payload.mountPath !== SKEL_MOUNT)
      .map((payload) => [payloadKey(family.name, payload.name), { family, payload }] as const),
  ),
)
assert.equal(
  Object.keys(image.payloads).length,
  expectedPayloads.size,
  'Unexpected image payload count',
)
for (const [key, descriptor] of Object.entries(image.payloads)) {
  const expected = expectedPayloads.get(key)
  assert(expected, `Unexpected image payload ${key}`)
  assert.equal(descriptor.key, key)
  assert.equal(descriptor.family, expected.family.name)
  assert.equal(descriptor.name, expected.payload.name)
  assert.equal(descriptor.mountPath, expected.payload.mountPath)
  assert.equal(descriptor.url, RELEASE_BASE + expected.payload.filename)
  assert.equal(descriptor.sha256, expected.payload.descriptor.compressedSha256)
  assert.equal(descriptor.compressedBytes, expected.payload.descriptor.compressedBytes)
  assert.equal(descriptor.tarBytes, expected.payload.descriptor.tarBytes)
  assert.equal(descriptor.payloadFiles, expected.payload.descriptor.payloadCount)
  assert.equal(descriptor.payloadBytes, expected.payload.descriptor.payloadBytes)
}

const probes = families.flatMap((family) =>
  family.payloads.map(({ filename, descriptor }) =>
    verifyLiveHead(RELEASE_BASE + filename, descriptor.compressedBytes, GZIP_MEDIA_TYPE),
  ),
)
for (const unit of image.units) {
  const url = image.urls[unit.name]
  assert(
    typeof url === 'string' && url.startsWith(RELEASE_BASE) && url.endsWith('.wasm'),
    `Invalid unit URL: ${url}`,
  )
  probes.push(verifyLiveHead(url, unit.file.bytes, WASM_MEDIA_TYPE))
}
for (const family of families) {
  for (const program of family.programs) {
    for (const file of forkFiles(family, program)) {
      probes.push(verifyLiveHead(RELEASE_BASE + file.filename, file.bytes, WASM_MEDIA_TYPE))
    }
  }
}
await Promise.all(probes)

console.log(
  `Verified ${families.length} live families (${image.units.length} programs) from ${CATALOG_URL} and runtime ${dependencies[RUNTIME]} on host interface ${HOST_INTERFACE}.`,
)
