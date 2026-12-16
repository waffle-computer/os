import {
  Errno,
  type LazyPathRegistration,
  type LazyPathSpec,
  type RuntimeFilesystem,
} from '@waffle-os/runtime'
import { CURRENT, PYTHON, member, type Unit } from './catalog'
import { isValidDemoName } from './demo-contract'
import type { PreviewDemos } from './demos'
import { errno, ROOT_OPTIONS } from './disk'
import { DEMO_BIN_DIR } from './etc'
import type { Provisioner } from './provision'
import { DIRECTORY } from './storage'

const CURRENT_PREFIX = '/' + CURRENT
const LIB_PREFIX = '/Lib/'
const CURRENT_LIB_PREFIX = `${CURRENT_PREFIX}${LIB_PREFIX}`
const DEMO_PREFIX = `${DEMO_BIN_DIR}/`
const DEMO_DIR_CHAIN = ['/run', DEMO_BIN_DIR] as const

export function pathsForUnits(units: readonly Unit[]): string[] {
  const paths: string[] = []
  for (const unit of units) {
    paths.push(unit.file.path, `${CURRENT_PREFIX}${unit.file.path}`)
    for (const alias of unit.links) {
      paths.push(alias.path, `${CURRENT_PREFIX}${alias.path}`)
    }
  }
  return paths
}

export function prefixesForUnits(units: readonly Unit[]): string[] {
  const hasPython = units.some((unit) => unit.name === PYTHON)
  return hasPython ? [LIB_PREFIX, CURRENT_LIB_PREFIX] : []
}

export function buildLazySpec(provisioner: Provisioner): LazyPathSpec {
  const missing = provisioner.image.units.filter((unit) => !provisioner.installed(unit))
  const paths = pathsForUnits(missing)
  const prefixes = prefixesForUnits(missing).concat([DEMO_PREFIX])
  return { paths, prefixes }
}

export function specForCommittedUnits(units: readonly Unit[]): Partial<LazyPathSpec> {
  return {
    paths: pathsForUnits(units),
    prefixes: prefixesForUnits(units),
  }
}

function toLogicalPath(path: string): string {
  if (path.startsWith(CURRENT_PREFIX + '/')) {
    return path.slice(CURRENT_PREFIX.length)
  }
  return path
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
  const logical = toLogicalPath(path)
  if (logical.startsWith(LIB_PREFIX)) {
    const pythonUnit = provisioner.image.units.find((unit) => unit.name === PYTHON)
    if (pythonUnit) await provisioner.wait([pythonUnit], signal)
    return
  }
  const matched = provisioner.image.units.find((unit) => member(unit, logical))
  if (matched) await provisioner.wait([matched], signal)
}

export async function registerCatalogLazyPaths(
  fs: RuntimeFilesystem,
  provisioner: Provisioner,
  demos: PreviewDemos,
  signal: AbortSignal,
): Promise<LazyPathRegistration | undefined> {
  await ensureDemoBinDirectory(fs, signal)
  if (typeof fs.registerLazyPaths !== 'function') return undefined
  const spec = buildLazySpec(provisioner)
  return fs.registerLazyPaths(spec, (path, waitSignal) =>
    materializeLazyPath(fs, provisioner, demos, path, waitSignal),
  )
}
