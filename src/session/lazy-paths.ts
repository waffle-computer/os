import type { LazyPathRegistration, LazyPathSpec, RuntimeFilesystem } from '@waffle-os/runtime'
import {
  CURRENT,
  PYTHON_STDLIB_KEY,
  PYTHON_LIBRARY,
  ROOT_MOUNT,
  type Image,
  type Manifest,
  type PayloadDescriptor,
  type Unit,
} from './catalog'
import type { Provisioner } from './provision'

const CURRENT_LIB_PREFIX = `/${CURRENT}${PYTHON_LIBRARY}`

function payloadLazyPrefixes(descriptor: PayloadDescriptor): readonly string[] {
  if (descriptor.mountPath === ROOT_MOUNT) {
    if (descriptor.key === PYTHON_STDLIB_KEY) return [PYTHON_LIBRARY, CURRENT_LIB_PREFIX]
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

function payloadLazySpec(image: Image, keys: readonly string[]): LazyPathSpec {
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
        required.has(descriptor.key) && record.payloads[descriptor.key] !== descriptor.sha256,
    )
    .map((descriptor) => descriptor.key)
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

async function materializeLazyPath(
  provisioner: Provisioner,
  path: string,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted()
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

export function registerCatalogLazyPaths(
  fs: RuntimeFilesystem,
  provisioner: Provisioner,
): LazyPathRegistration | undefined {
  const { image, record } = provisioner
  const spec = payloadLazySpec(image, unhydratedRequiredKeys(image, record))
  if (!spec.prefixes.length) return
  return fs.registerLazyPaths(spec, (path, signal) =>
    materializeLazyPath(provisioner, path, signal),
  )
}
