import { Kind, rooted, stat, sync } from './disk'
import { pin } from './ownership'
import type { Manifest } from './catalog'
import type {
  Runtime,
  RuntimeFilesystem,
  RuntimeSupport,
  RootedFilesystem,
} from '@waffle-os/runtime'

export const WORKSPACE = 'waffle-os'
export const OPFS = 'opfs'
export const RELOAD_GRACE_MS = 1_200
const HOME_PARENT = 'home'
const HOME_ENTRY = 'home/user'
export const DIRECTORY = 'dir'
export const HOME = `/${HOME_ENTRY}`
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
  if (error instanceof Error) return error.message || error.name || 'Unknown error'
  return typeof error === 'string' && error ? error : 'Unknown error'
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
  const exists = await rooted(filesystem, checkHome)
  signal.throwIfAborted()
  if (!exists) await filesystem.mkdirp(HOME)
}

async function checkHome(root: RootedFilesystem) {
  for (const path of [HOME_PARENT, HOME_ENTRY]) {
    const entry = await stat(root, path)
    if (entry && entry.kind !== Kind.Directory) throw new Error('Expected a directory at /' + path)
    if (!entry) return false
  }
  return true
}

export async function replaceHome(
  filesystem: RuntimeFilesystem,
  signal: AbortSignal,
  record: Manifest,
) {
  await rooted(filesystem, async (root) => {
    await pin(root, record)
    await checkHome(root)
    signal.throwIfAborted()
    if (await stat(root, HOME_ENTRY)) await root.unlink(HOME_ENTRY, { recursive: true })
    signal.throwIfAborted()
    await filesystem.mkdirp(HOME)
    await sync(root)
  })
}
