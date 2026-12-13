import type { Runtime, RuntimeFilesystem, RuntimeSupport } from '@waffle-os/runtime'

export const WORKSPACE = 'waffle-os'
export const OPFS = 'opfs'
export const RELOAD_GRACE_MS = 1_200
export const NO_GRACE = 0
const HOME_PARENT = '/home'
const HOME_ENTRY = 'home/user'
export const DIRECTORY = 'dir'
export const HOME = `/${HOME_ENTRY}`
export const PROGRAM_TREES = ['/bin', '/usr', '/Lib', '/cross-build']
const TEMPORARY = 'tmpfs'
const ROOT_OPTIONS = { symlinks: 'reject' } as const
const DURABLE = 'durable'

export function checkContext(secure: boolean, isolated: boolean, topLevel: boolean) {
  if (!secure) throw new Error('A secure context is required.')
  if (!topLevel) throw new Error('Embedded pages cannot open this workspace.')
  if (!isolated) throw new Error('Cross-origin isolation is missing. Check COOP and COEP headers.')
}

export function checkSupport(support: RuntimeSupport) {
  if (!support.worker) throw new Error('The module worker could not start.')
  if (!support.sharedArrayBuffer)
    throw new Error('SharedArrayBuffer is unavailable across threads.')
}

export function describe(error: unknown) {
  if (error instanceof Error) return error.message
  return typeof error === 'string' ? error : 'Unknown error'
}

export async function storageInfo(storage?: StorageManager) {
  const [estimate, persisted] = await Promise.allSettled([
    Promise.resolve().then(() => storage?.estimate?.()),
    Promise.resolve().then(() => storage?.persisted?.()),
  ])
  return {
    estimate: estimate.status === 'fulfilled' ? estimate.value : undefined,
    persisted: persisted.status === 'fulfilled' ? persisted.value : undefined,
  }
}

export async function prepare(runtime: Runtime, signal: AbortSignal) {
  const { filesystem } = runtime
  await filesystem.ready()
  signal.throwIfAborted()
  if (filesystem.vfs.storage !== OPFS)
    throw new Error(`Unexpected storage backend ${filesystem.vfs.storage}.`)
  // Public rooted handles create as root. mkdirp creates a guest-owned home.
  // Before admission, no guest can replace either component between checks.
  for (const path of [HOME_PARENT, HOME]) {
    const entry = await filesystem.resolvePath(path)
    if (entry && entry.kind !== DIRECTORY) throw new Error(`Expected a directory at ${path}.`)
  }
  await filesystem.mkdirp(HOME)
}

export async function mountPrograms({ mounts }: Runtime, signal: AbortSignal) {
  for (const at of PROGRAM_TREES) {
    signal.throwIfAborted()
    await mounts.mount({ at, type: TEMPORARY, createMountPoint: true })
  }
  signal.throwIfAborted()
}

export async function replaceHome(filesystem: RuntimeFilesystem, signal: AbortSignal) {
  const root = await filesystem.root('/', ROOT_OPTIONS)
  try {
    signal.throwIfAborted()
    await root.unlink(HOME_ENTRY, { recursive: true })
    await filesystem.mkdirp(HOME)
    const receipt = await root.sync()
    if (receipt.kind !== DURABLE) throw new Error('Storage did not confirm a durable save.')
  } finally {
    await root.close()
  }
}
