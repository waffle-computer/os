import { Kind, rooted, stat, sync } from './disk'
import { pin } from './ownership'
import type { Manifest } from './catalog'
import {
  Errno,
  VfsErrnoError,
  VfsError,
  type Runtime,
  type RuntimeFilesystem,
  type RuntimeSupport,
  type RootedFilesystem,
  type VfsErrorCode,
} from '@waffle-os/runtime'
import { Remedy, type State } from './state'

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

export const StorageCode = {
  HandoffTimeout: 'STORAGE_HANDOFF_TIMEOUT',
  IoError: 'IO_ERROR',
} as const satisfies Record<string, VfsErrorCode>

const RETRY_HEADLINE: Partial<Record<VfsErrorCode, string>> = {
  [StorageCode.HandoffTimeout]: 'A closing tab or worker still holds Waffle OS storage.',
  [StorageCode.IoError]: 'Waffle OS storage failed.',
}

interface StorageVerdict {
  readonly code: VfsErrorCode
  readonly detail?: string
}

function classify(error: unknown): StorageVerdict | undefined {
  if (error instanceof VfsErrnoError) {
    return error.errno === Errno.EIO
      ? { code: StorageCode.IoError, detail: error.message }
      : undefined
  }
  if (!(error instanceof VfsError)) return undefined
  if (!error.detail) return { code: error.code }
  return { code: error.code, detail: `${error.detail.name}: ${error.detail.message}` }
}

/** The Failed state fields for a startup error: its code, the browser's text and a remedy. */
export function failure(error: unknown): Pick<State, 'message' | 'code' | 'detail' | 'remedy'> {
  const message = describe(error)
  const verdict = classify(error)
  if (!verdict) return { message }
  const headline = RETRY_HEADLINE[verdict.code]
  if (!headline) return { message, ...verdict }
  return { message: `${headline} ${message}`, remedy: Remedy.Retry, ...verdict }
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
    throw new Error(
      `Waffle OS needs OPFS storage, but the runtime opened ${filesystem.vfs.storage}. Open it in its own HTTPS tab with site storage allowed.`,
    )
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
