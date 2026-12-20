import {
  Errno,
  type LazyPathRegistration,
  type LazyPathSpec,
  type RuntimeFilesystem,
} from '@waffle-os/runtime'
import { CURRENT, PYTHON } from './catalog'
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

export const LIBRARY_SPEC = { prefixes: [LIB_PREFIX, CURRENT_LIB_PREFIX] } as const

export function buildLazySpec(provisioner: Provisioner): LazyPathSpec {
  const python = provisioner.image.units.some((unit) => unit.name === PYTHON)
  const prefixes = [DEMO_PREFIX]
  if (python && !provisioner.record.archive) prefixes.push(...LIBRARY_SPEC.prefixes)
  return { prefixes }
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
  if (!LIBRARY_SPEC.prefixes.some((prefix) => path.startsWith(prefix))) return
  const python = provisioner.image.units.find((unit) => unit.name === PYTHON)
  if (python) await provisioner.wait([python], signal)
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
