import { Kind, rooted, stat, sync } from './disk'
import { pin, validateOfflineWorkspace } from './ownership'
import type { Image, Manifest } from './catalog'
import { HOME_ENTRY, HOME_PARENT, initializeHome } from './home/initialize'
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
  RuntimeStartupStage,
  UnsupportedFormatError,
  VfsErrorCode,
} from '@waffle-os/runtime'
import { checkContext, describe, Remedy, sentences, Wait, type State } from './state'

export { checkContext, describe, sentences }

export const WORKSPACE = 'waffle-os-home'
export const OPFS = 'opfs'
export const DIRECTORY = 'dir'
export const HOME = `/${HOME_ENTRY}`

export function checkSupport(support: RuntimeSupport) {
  if (!support.worker) throw new Error('The module worker could not start.')
  if (!support.sharedArrayBuffer)
    throw new Error('SharedArrayBuffer is unavailable across threads.')
}

const OPFS_HINT = 'Open Waffle OS in its own HTTPS tab with OPFS storage enabled and retry.'

const CLEARED_MESSAGE = "The browser's data for this site was cleared."
const UNSAVED = 'The files in Waffle OS are gone, including any that were not saved yet.'
const RESTART_ADVICE =
  "The browser can't open its storage for this site. Files may still be there. " +
  'Close all Waffle OS tabs and restart the browser, then try again.'

interface Advice {
  readonly lead?: string
  readonly hint?: string
  readonly remedy?: Remedy
}

const ADVICE: Partial<Record<VfsErrorCode, Advice>> = {
  // An older or a newer version may have written it. The runtime's own text says what helps.
  [VfsErrorCode.UnsupportedFormat]: {
    lead: 'This version of Waffle OS cannot open the workspace.',
  },
  [VfsErrorCode.CorruptDisk]: {
    lead: 'The Waffle OS workspace is damaged.',
    hint: 'Erase it to start with a fresh home and default settings.',
    remedy: Remedy.EraseWorkspace,
  },
  // The error cannot tell a slow handoff from a lock the browser never releases, so both get
  // the advice that works for the second.
  [VfsErrorCode.StorageHandoffTimeout]: {
    lead: "The browser is still holding this workspace's storage.",
    hint: 'Close every tab of this site and restart the browser, then retry.',
    remedy: Remedy.Retry,
  },
  [VfsErrorCode.IoError]: { lead: 'Waffle OS storage failed.', remedy: Remedy.Retry },
  [VfsErrorCode.StorageUnavailable]: { hint: OPFS_HINT },
}

interface StorageVerdict {
  readonly code: VfsErrorCode
  readonly detail?: string
}

function classify(error: unknown): StorageVerdict | undefined {
  if (error instanceof VfsErrnoError) {
    return error.errno === Errno.EIO
      ? { code: VfsErrorCode.IoError, detail: error.message }
      : undefined
  }
  // It has a code like a `VfsError`, but is none.
  if (error instanceof UnsupportedFormatError) return { code: error.code }
  if (!(error instanceof VfsError)) return undefined
  if (!error.detail) return { code: error.code }
  return { code: error.code, detail: `${error.detail.name}: ${error.detail.message}` }
}

export type FailureFields = Pick<State, 'message' | 'code' | 'detail' | 'remedy'>

/** The site's data was cleared, so nothing that was stored is left. Only a new page starts again. */
function cleared(verdict: StorageVerdict, ...more: readonly string[]): FailureFields {
  return {
    message: sentences(CLEARED_MESSAGE, ...more),
    remedy: Remedy.StartFresh,
    ...verdict,
  }
}

/** The Failed state fields for a startup error: its code, the browser's text and a remedy. */
export function failure(error: unknown): FailureFields {
  const verdict = classify(error)
  if (!verdict) return { message: sentences(describe(error)) }
  // A failed open alone cannot tell us whether the browser lost any files.
  if (verdict.code === VfsErrorCode.StorageRestartRequired)
    return {
      ...verdict,
      message: RESTART_ADVICE,
      detail: verdict.detail ?? describe(error),
      remedy: Remedy.Retry,
    }
  const { lead, hint, remedy } = ADVICE[verdict.code] ?? {}
  const message = sentences(lead, describe(error), hint)
  return remedy ? { message, remedy, ...verdict } : { message, ...verdict }
}

/**
 * Whether presence ended because this page is from before the site's data was cleared. Only the
 * code tells: the runtime does not export the class of that error, which is no `VfsError`.
 */
export function isOutdated(error: Error): boolean {
  return 'code' in error && error.code === VfsErrorCode.OwnerLost
}

type FailedLoss = Exclude<OwnerLossReason, typeof OwnerLossReason.Superseded>

/**
 * The Failed state fields for a runtime that lost its storage for a reason other than a successor.
 * Under a system that `ran`, files that were not saved yet went with it.
 */
export function lossFailure(
  loss: OwnerLoss & { readonly reason: FailedLoss },
  ran: boolean,
): FailureFields {
  if (loss.reason === OwnerLossReason.StorageLost) {
    const verdict = { code: VfsErrorCode.OwnerLost, detail: loss.message }
    return ran ? cleared(verdict, UNSAVED) : cleared(verdict)
  }
  return {
    message: sentences(
      'Waffle OS storage stopped working.',
      loss.message,
      'Retry to boot from the saved disk.',
    ),
    code: VfsErrorCode.OwnerLost,
    detail: loss.message,
    remedy: Remedy.Retry,
  }
}

/** The waits a startup stage reports; presence reports the others. */
type StageWait = typeof Wait.PreviousOwner | typeof Wait.StorageHandoff

const STAGE_WAIT: Partial<Record<RuntimeStartupStage, StageWait>> = {
  [RuntimeStartupStage.LockWaiting]: Wait.PreviousOwner,
  [RuntimeStartupStage.StorageHandoff]: Wait.StorageHandoff,
}

const WAIT_OVER: readonly RuntimeStartupStage[] = [
  RuntimeStartupStage.LockAcquired,
  RuntimeStartupStage.StorageReady,
]

const UNNAMED_FILE = 'Waffle OS storage'

function heldFile(detail: unknown): string {
  if (typeof detail !== 'object' || detail === null || !('file' in detail)) return UNNAMED_FILE
  return typeof detail.file === 'string' && detail.file !== '' ? detail.file : UNNAMED_FILE
}

export const WAITING_FOR_CLOSE = 'Waiting for the previous Waffle OS session to close.'

const WAIT_MESSAGE: Record<StageWait, (detail: unknown) => string> = {
  [Wait.PreviousOwner]: () => WAITING_FOR_CLOSE,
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

type StorageHost = { readonly storage?: Partial<Pick<StorageManager, 'persist'>> }

/** The browser may leave a permission prompt open indefinitely. Only persisted() reports its state. */
export async function requestPersistence(host: StorageHost | undefined) {
  try {
    await host?.storage?.persist?.()
  } catch {
    // A browser can deny access to the storage manager itself. Try again on the next boot.
  }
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

export function assertOpfs(filesystem: RuntimeFilesystem): void {
  if (filesystem.vfs.storage !== OPFS) {
    throw new Error(
      `Waffle OS needs OPFS storage, but the runtime opened ${filesystem.vfs.storage}. ${OPFS_HINT}`,
    )
  }
}

export async function prepare(
  runtime: Runtime,
  signal: AbortSignal,
  initial: () => Pick<Image, 'homeDefault'> | undefined,
  onReady?: () => void,
) {
  const { filesystem } = runtime
  await filesystem.ready()
  signal.throwIfAborted()
  assertOpfs(filesystem)
  onReady?.()
  const exists = await rooted(filesystem, checkHome)
  signal.throwIfAborted()
  if (!exists) await filesystem.mkdirp(HOME)
  signal.throwIfAborted()
  const settings = initial()
  if (settings) await initializeHome(filesystem, settings.homeDefault, signal)
}

async function checkHome(root: RootedFilesystem) {
  for (const path of [HOME_PARENT, HOME_ENTRY]) {
    const entry = await stat(root, path)
    if (entry && entry.kind !== Kind.Directory) throw new Error('Expected a directory at /' + path)
    if (!entry) return false
  }
  return true
}

async function replaceHomeInRoot(
  filesystem: RuntimeFilesystem,
  root: RootedFilesystem,
  signal: AbortSignal,
  createWhenMissing = true,
) {
  const exists = await checkHome(root)
  signal.throwIfAborted()
  if (!exists && !createWhenMissing) return
  if (exists) await root.unlink(HOME_ENTRY, { recursive: true })
  signal.throwIfAborted()
  await filesystem.mkdirp(HOME)
  await sync(root)
}

export async function replaceHome(
  filesystem: RuntimeFilesystem,
  signal: AbortSignal,
  record: Manifest,
) {
  await rooted(filesystem, async (root) => {
    await pin(root, record)
    await replaceHomeInRoot(filesystem, root, signal)
  })
}

export async function replaceOfflineHome(filesystem: RuntimeFilesystem, signal: AbortSignal) {
  await rooted(filesystem, async (root) => {
    const { initialized } = await validateOfflineWorkspace(root)
    await replaceHomeInRoot(filesystem, root, signal, initialized)
  })
}
