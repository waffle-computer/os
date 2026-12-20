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

export function payloadLazySpec(image: Image, keys: readonly string[]): LazyPathSpec {
  const prefixes: string[] = []
  for (const key of keys) {
    const descriptor = image.payloads[key]
    if (!descriptor) continue
    for (const prefix of payloadLazyPrefixes(descriptor)) {
      if (!prefixes.includes(prefix)) prefixes.push(prefix)
    }
  }
  return { prefixes }
}

export function buildLazySpec(provisioner: Provisioner): LazyPathSpec {
  const required = new Set(provisioner.image.units.flatMap((unit) => unit.payloads))
  const pendingKeys = Object.values(provisioner.image.payloads)
    .filter(
      (descriptor) =>
        required.has(descriptor.key) &&
        provisioner.record.payloads[descriptor.key] !== descriptor.sha256,
    )
    .map((descriptor) => descriptor.key)
  return {
    prefixes: [DEMO_PREFIX].concat(payloadLazySpec(provisioner.image, pendingKeys).prefixes),
  }
}

function findPayloadForPath(image: Image, path: string): PayloadDescriptor | undefined {
  let best: PayloadDescriptor | undefined
  let bestLength = 0
  for (const descriptor of Object.values(image.payloads)) {
    for (const prefix of payloadLazyPrefixes(descriptor)) {
      if (!path.startsWith(prefix) || prefix.length <= bestLength) continue
      best = descriptor
      bestLength = prefix.length
    }
  }
  return best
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
  const descriptor = findPayloadForPath(provisioner.image, path)
  if (!descriptor) return
  if (provisioner.record.payloads[descriptor.key] === descriptor.sha256) return
  const unit = findHydratingUnit(provisioner.image, descriptor)
  if (unit) await provisioner.wait([unit], signal)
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
