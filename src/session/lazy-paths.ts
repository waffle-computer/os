import {
  Errno,
  type LazyPathRegistration,
  type LazyPathSpec,
  type RuntimeFilesystem,
} from '@waffle-os/runtime'
import {
  CURRENT,
  PYTHON_STDLIB_KEY,
  ROOT_MOUNT,
  type Image,
  type Manifest,
  type PayloadDescriptor,
  type Unit,
} from './catalog'
import { isValidDemoName } from './demo-contract'
import type { PreviewDemos } from './demos'
import { errno, ROOT_OPTIONS } from './disk'
import { DEMO_BIN_DIR } from './etc'
import type { Provisioner } from './provision'
import { DIRECTORY } from './storage'

const LIB_PREFIX = '/Lib/'
const CURRENT_LIB_PREFIX = `/${CURRENT}${LIB_PREFIX}`
const DEMO_PREFIX = `${DEMO_BIN_DIR}/`
const DEMO_DIR_CHAIN = ['/run', DEMO_BIN_DIR] as const

export function payloadLazyPrefixes(descriptor: PayloadDescriptor): readonly string[] {
  if (descriptor.mountPath === ROOT_MOUNT) {
    if (descriptor.key === PYTHON_STDLIB_KEY) return [LIB_PREFIX, CURRENT_LIB_PREFIX]
    return []
  }
  const prefix = descriptor.mountPath + '/'
  return [prefix, `/${CURRENT}${prefix}`]
}

function appendUnique(target: string[], items: readonly string[]) {
  for (const item of items) {
    if (!target.includes(item)) target.push(item)
  }
}

export function payloadLazySpec(image: Image, keys: readonly string[]): LazyPathSpec {
  const prefixes: string[] = []
  for (const key of keys) {
    const descriptor = image.payloads[key]
    if (descriptor) appendUnique(prefixes, payloadLazyPrefixes(descriptor))
  }
  return { prefixes }
}

function unhydratedRequiredKeys(image: Image, record: Manifest): readonly string[] {
  const required = new Set(image.units.flatMap((unit) => unit.payloads))
  return Object.values(image.payloads)
    .filter(
      (descriptor) =>
        required.has(descriptor.key) && record.payloads?.[descriptor.key] !== descriptor.sha256,
    )
    .map((descriptor) => descriptor.key)
}

export function buildLazySpec(provisioner: Provisioner): LazyPathSpec {
  const pendingKeys = unhydratedRequiredKeys(provisioner.image, provisioner.record)
  return {
    prefixes: [DEMO_PREFIX].concat(payloadLazySpec(provisioner.image, pendingKeys).prefixes),
  }
}

/** Return only those prefixes of `keys` that have no remaining unhydrated required payload. */
export function materializedLazySpec(
  image: Image,
  record: Manifest,
  keys: readonly string[],
): LazyPathSpec {
  const stillPending = new Set(
    payloadLazySpec(image, unhydratedRequiredKeys(image, record)).prefixes,
  )
  const prefixes = payloadLazySpec(image, keys).prefixes.filter(
    (prefix) => !stillPending.has(prefix),
  )
  return { prefixes }
}

function matchesLazyPrefix(path: string, prefix: string): boolean {
  if (path.startsWith(prefix)) return true
  return path.length === prefix.length - 1 && prefix.startsWith(path)
}

function longestMatchingPrefix(descriptor: PayloadDescriptor, path: string): number {
  let best = 0
  for (const prefix of payloadLazyPrefixes(descriptor)) {
    if (matchesLazyPrefix(path, prefix) && prefix.length > best) best = prefix.length
  }
  return best
}

function matchingUnhydratedPayloads(
  provisioner: Provisioner,
  path: string,
): readonly PayloadDescriptor[] {
  const pendingKeys = new Set(unhydratedRequiredKeys(provisioner.image, provisioner.record))
  let bestLength = 0
  let matched: PayloadDescriptor[] = []
  for (const key of pendingKeys) {
    const descriptor = provisioner.image.payloads[key]
    if (!descriptor) continue
    const matchLength = longestMatchingPrefix(descriptor, path)
    if (!matchLength || matchLength < bestLength) continue
    if (matchLength > bestLength) {
      bestLength = matchLength
      matched = [descriptor]
      continue
    }
    matched.push(descriptor)
  }
  return matched
}

function findHydratingUnit(image: Image, descriptor: PayloadDescriptor): Unit | undefined {
  return (
    image.units.find(
      (unit) => unit.family === descriptor.family && unit.payloads.includes(descriptor.key),
    ) ?? image.units.find((unit) => unit.payloads.includes(descriptor.key))
  )
}

async function ensureDemoBinDirectory(fs: RuntimeFilesystem, signal: AbortSignal): Promise<void> {
  for (const dir of DEMO_DIR_CHAIN) {
    signal.throwIfAborted()
    const existing = await fs.stat(dir, { follow: false })
    if (existing) {
      if (existing.kind !== DIRECTORY) throw new Error(`Expected directory at ${dir}`)
      continue
    }
    try {
      await fs.mkdirp(dir)
    } catch (error) {
      if (errno(error) !== Errno.EEXIST) throw error
    }
  }
}

async function linkDemoCommand(
  fs: RuntimeFilesystem,
  name: string,
  targetPath: string,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted()
  const root = await fs.root(DEMO_BIN_DIR, ROOT_OPTIONS)
  try {
    signal.throwIfAborted()
    try {
      await root.symlink(targetPath, name)
    } catch (error) {
      if (errno(error) !== Errno.EEXIST) throw error
    }
  } finally {
    await root.close()
  }
}

export async function materializeLazyPath(
  fs: RuntimeFilesystem,
  provisioner: Provisioner,
  demos: PreviewDemos,
  path: string,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted()
  if (path.startsWith(DEMO_PREFIX)) {
    const name = path.slice(DEMO_PREFIX.length)
    if (!name || name.includes('/') || !isValidDemoName(name)) return
    const cachedPath = await demos.resolve(fs, name, signal)
    if (!cachedPath) return
    await ensureDemoBinDirectory(fs, signal)
    await linkDemoCommand(fs, name, cachedPath, signal)
    return
  }
  const descriptors = matchingUnhydratedPayloads(provisioner, path)
  if (!descriptors.length) return
  const units = Array.from(
    new Set(
      descriptors
        .map((descriptor) => findHydratingUnit(provisioner.image, descriptor))
        .filter((unit): unit is Unit => unit !== undefined),
    ),
  )
  if (units.length) await provisioner.wait(units, signal)
}

export async function registerCatalogLazyPaths(
  fs: RuntimeFilesystem,
  provisioner: Provisioner,
  demos: PreviewDemos,
  signal: AbortSignal,
): Promise<LazyPathRegistration> {
  await ensureDemoBinDirectory(fs, signal)
  const spec = buildLazySpec(provisioner)
  return fs.registerLazyPaths(spec, (path, waitSignal) =>
    materializeLazyPath(fs, provisioner, demos, path, waitSignal),
  )
}
