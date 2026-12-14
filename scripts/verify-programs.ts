import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { manifest } from './manifest.ts'
import { dependencies } from '../package.json'

const RELEASE = 'https://packages.waffleos.dev/v1/program-releases/programs-v0.0.31'
const CATALOG_SHA256 = '9331cde9754f2bad50cd82a84497b73dc0ae70265e2b6ca62eac622450b4265d'
const HOST = 8
const RUNTIME = '@waffle-os/runtime'
const SCOPE = '@waffle-os/'
const PROGRAMS = [
  'base',
  'coreutils',
  'findutils',
  'grep',
  'ripgrep',
  'sed',
  'diffutils',
  'jq',
  'tar',
  'python',
]
const runtimeEntry = Bun.resolveSync(RUNTIME, process.cwd())
const names = PROGRAMS.map((name) => SCOPE + name)

interface Archive {
  name: string
  version: string
  url: string
  sha256: string
  waffleHostInterface: number
}
interface Family extends Archive {
  closureDependencies: Record<string, string>
  artifacts: { path: string; sha256: string }[]
}
interface Catalog {
  runtime: Archive
  packages: Family[]
}
type Lock = { packages: Record<string, [string, ...unknown[]]> }

async function verified(url: string, sha256: string) {
  const response = await fetch(url, { redirect: 'error' })
  assert(response.ok, `${url} returned ${response.status}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256, url)
  return bytes
}

async function verifyArchive(archive: Archive, lock: Lock, spec: string) {
  const { name, version, url, sha256 } = archive
  const installed = await Bun.file(join('node_modules', name, 'package.json')).json()
  assert.equal(installed.name, name)
  assert.equal(installed.version, version, name)
  assert.equal(installed.waffleHostInterface, HOST, name)
  assert.equal(archive.waffleHostInterface, HOST, name)
  const entry = lock.packages[name]
  assert.equal(entry?.[0], `${name}@${spec}`)
  const bytes = await verified(url, sha256)
  assert.equal(entry?.at(-1), 'sha512-' + createHash('sha512').update(bytes).digest('base64'), name)
}

async function verifyFamily(family: Family, lock: Lock, pins: Record<string, string>) {
  const { name, url, artifacts } = family
  assert.equal(Bun.resolveSync(RUNTIME, resolve('node_modules', name)), runtimeEntry, name)
  assert.equal(pins[name], url, name)
  assert(url.startsWith(RELEASE + '/') && url.endsWith('.tgz'), url)
  await verifyArchive(family, lock, url)
  for (const artifact of artifacts) {
    const path = join('node_modules', name, artifact.path)
    const hash = createHash('sha256').update(readFileSync(path)).digest('hex')
    assert.equal(hash, artifact.sha256, path)
  }
}

function parseSemver(version: string): readonly [number, number, number] {
  const parts = version.split('.').map(Number)
  assert.equal(parts.length, 3, `Invalid semver: ${version}`)
  for (const part of parts)
    assert(Number.isInteger(part) && part >= 0, `Invalid semver: ${version}`)
  return [parts[0]!, parts[1]!, parts[2]!]
}

async function verifyRuntime(catalogRuntime: Archive, lock: Lock, spec: string) {
  if (spec === catalogRuntime.version) {
    await verifyArchive(catalogRuntime, lock, spec)
    return
  }
  const [catMaj, catMin, catPatch] = parseSemver(catalogRuntime.version)
  const [specMaj, specMin, specPatch] = parseSemver(spec)
  assert.equal(specMaj, catMaj, RUNTIME)
  assert.equal(specMin, catMin, RUNTIME)
  assert(specPatch >= catPatch, `${RUNTIME}@${spec} older than catalog ${catalogRuntime.version}`)
  assert.equal(catalogRuntime.waffleHostInterface, HOST, RUNTIME)
  const installed = await Bun.file(join('node_modules', RUNTIME, 'package.json')).json()
  assert.equal(installed.name, RUNTIME)
  assert.equal(installed.version, spec, RUNTIME)
  assert.equal(installed.waffleHostInterface, HOST, RUNTIME)
  const entry = lock.packages[RUNTIME]
  assert.equal(entry?.[0], `${RUNTIME}@${spec}`)
  const url = `https://registry.npmjs.org/${RUNTIME}/-/runtime-${spec}.tgz`
  const response = await fetch(url, { redirect: 'error' })
  assert(response.ok, `${url} returned ${response.status}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  assert.equal(
    entry?.at(-1),
    'sha512-' + createHash('sha512').update(bytes).digest('base64'),
    RUNTIME,
  )
}

const catalog: Catalog = JSON.parse(
  (await verified(`${RELEASE}/program-release.json`, CATALOG_SHA256)).toString(),
)
const lock = Bun.JSONC.parse(await Bun.file('bun.lock').text()) as Lock
const resolved = Object.keys(lock.packages).filter((key) => key.includes(SCOPE))
assert.deepEqual(resolved.toSorted(), names.concat(RUNTIME).toSorted())
assert.equal(catalog.runtime.name, RUNTIME)
const families = catalog.packages.filter(({ name }) => names.includes(name))
assert.deepEqual(families.map(({ name }) => name).toSorted(), names.toSorted())
const base = families.find(({ name }) => name === '@waffle-os/base')
assert(base)
const pins = { ...dependencies, ...base.closureDependencies }
await Promise.all(
  families
    .map((family) => verifyFamily(family, lock, pins))
    .concat(verifyRuntime(catalog.runtime, lock, dependencies[RUNTIME])),
)
const image = manifest()
assert.equal(image.host, HOST)
assert.equal(image.release, RELEASE.split('/').at(-1))
console.log(
  `Verified ${families.length} guest families and runtime ${dependencies[RUNTIME]} on host interface ${HOST}.`,
)
