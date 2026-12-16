import { Kind, rooted, stat, sync } from './disk'
import { pin } from './ownership'
import type { Manifest } from './catalog'
import {
  Errno,
  OwnerLossReason,
  VfsErrnoError,
  VfsError,
  type OwnerLoss,
  type Runtime,
  type RuntimeFilesystem,
  type RuntimeSupport,
  type RootedFilesystem,
  type RuntimeStartupStage,
  type VfsErrorCode,
} from '@waffle-os/runtime'
import { Remedy, Wait, type State } from './state'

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
  CorruptDisk: 'CORRUPT_DISK',
  HandoffTimeout: 'STORAGE_HANDOFF_TIMEOUT',
  IoError: 'IO_ERROR',
  OwnerLost: 'OWNER_LOST',
  Unavailable: 'STORAGE_UNAVAILABLE',
} as const satisfies Record<string, VfsErrorCode>

const OPFS_HINT = 'Open Waffle OS in its own HTTPS tab with OPFS storage enabled and retry.'

interface Advice {
  readonly lead?: string
  readonly hint?: string
  readonly remedy?: Remedy
}

const ADVICE: Partial<Record<VfsErrorCode, Advice>> = {
  [StorageCode.CorruptDisk]: {
    lead: 'The Waffle OS workspace is damaged.',
    hint: 'Erase it to start again with an empty /home/user.',
    remedy: Remedy.EraseWorkspace,
  },
  // The error cannot tell a slow handoff from a lock the browser never releases, so both get
  // the advice that works for the second.
  [StorageCode.HandoffTimeout]: {
    lead: "The browser is still holding this workspace's storage.",
    hint: 'Close every tab of this site and restart the browser, then retry.',
    remedy: Remedy.Retry,
  },
  [StorageCode.IoError]: { lead: 'Waffle OS storage failed.', remedy: Remedy.Retry },
  [StorageCode.Unavailable]: { hint: OPFS_HINT },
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
  const verdict = classify(error)
  if (!verdict) return { message: describe(error) }
  const { lead, hint, remedy } = ADVICE[verdict.code] ?? {}
  const message = [lead, describe(error), hint].filter(Boolean).join(' ')
  return remedy ? { message, remedy, ...verdict } : { message, ...verdict }
}

type FailedLoss = Exclude<OwnerLossReason, typeof OwnerLossReason.Superseded>

const LOSS_ADVICE: Record<FailedLoss, Required<Pick<Advice, 'lead' | 'hint'>>> = {
  [OwnerLossReason.StorageLost]: {
    lead: "This tab's Waffle OS storage is gone, for example because the site's data was cleared.",
    hint: 'Retry to boot again.',
  },
  [OwnerLossReason.Fault]: {
    lead: 'Waffle OS storage stopped working.',
    hint: 'Retry to boot from the saved disk.',
  },
}

/** The Failed state fields for a runtime that lost its storage for a reason other than a successor. */
export function lossFailure(
  loss: OwnerLoss & { readonly reason: FailedLoss },
): Required<Pick<State, 'message' | 'code' | 'detail' | 'remedy'>> {
  const { lead, hint } = LOSS_ADVICE[loss.reason]
  return {
    message: [lead, loss.message, hint].filter(Boolean).join(' '),
    code: StorageCode.OwnerLost,
    detail: loss.message,
    remedy: Remedy.Retry,
  }
}

export const StartupStage = {
  LockWaiting: 'lock-waiting',
  LockAcquired: 'lock-acquired',
  StorageHandoff: 'storage-handoff',
  StorageReady: 'storage-ready',
} as const satisfies Record<string, RuntimeStartupStage>

/** The waits a startup stage reports; presence reports the others. */
type StageWait = typeof Wait.PreviousOwner | typeof Wait.StorageHandoff

const STAGE_WAIT: Partial<Record<RuntimeStartupStage, StageWait>> = {
  [StartupStage.LockWaiting]: Wait.PreviousOwner,
  [StartupStage.StorageHandoff]: Wait.StorageHandoff,
}

const WAIT_OVER: readonly RuntimeStartupStage[] = [
  StartupStage.LockAcquired,
  StartupStage.StorageReady,
]

const UNNAMED_FILE = 'Waffle OS storage'

function heldFile(detail: unknown): string {
  if (typeof detail !== 'object' || detail === null || !('file' in detail)) return UNNAMED_FILE
  return typeof detail.file === 'string' && detail.file !== '' ? detail.file : UNNAMED_FILE
}

const WAIT_MESSAGE: Record<StageWait, (detail: unknown) => string> = {
  [Wait.PreviousOwner]: () => 'Waiting for the previous Waffle OS session to close.',
  [Wait.StorageHandoff]: (detail) =>
    `Waiting for a closing tab or worker to release ${heldFile(detail)}.`,
}

/** The Booting fields for a startup stage that waits on a previous owner, if it is one. */
export function startupWait(
  stage: RuntimeStartupStage,
  detail: unknown,
): Required<Pick<State, 'wait' | 'message'>> | undefined {
  const wait = STAGE_WAIT[stage]
  return wait ? { wait, message: WAIT_MESSAGE[wait](detail) } : undefined
}

export function endsWait(stage: RuntimeStartupStage): boolean {
  return WAIT_OVER.includes(stage)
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
      `Waffle OS needs OPFS storage, but the runtime opened ${filesystem.vfs.storage}. ${OPFS_HINT}`,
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
