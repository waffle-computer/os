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
  RuntimeStartupStage,
  VfsErrorCode,
} from '@waffle-os/runtime'
import { Remedy, Wait, type State } from './state'

export const WORKSPACE = 'waffle-os'
export const OPFS = 'opfs'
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

/** A full stop or the like, which a closing bracket or quote may follow. */
const SENTENCE_END = /[.!?…][)\]"'”’]*$/

/** Joins the parts there are, each ended as a sentence: an error's own text may lack a full stop. */
export function sentences(...parts: readonly (string | undefined)[]): string {
  return parts
    .map((part) => part?.trim() ?? '')
    .filter(Boolean)
    .map((part) => (SENTENCE_END.test(part) ? part : `${part}.`))
    .join(' ')
}

const OPFS_HINT = 'Open Waffle OS in its own HTTPS tab with OPFS storage enabled and retry.'

const CLEARED_MESSAGE = "The browser's data for this site was cleared."
const UNSAVED = 'The files in Waffle OS are gone, including any that were not saved yet.'
const CANNOT_OPEN = "The browser can't open its storage for this site."
const CHECK_FAILED = 'Restart the browser and try again. Files may still be there.'
const ERASE_BY_HAND =
  "Erasing them did not work. To erase them, clear this site's data in the browser's settings, " +
  'then reload the page.'

interface Advice {
  readonly lead?: string
  readonly hint?: string
  readonly remedy?: Remedy
}

const ADVICE: Partial<Record<VfsErrorCode, Advice>> = {
  [VfsErrorCode.CorruptDisk]: {
    lead: 'The Waffle OS workspace is damaged.',
    hint: 'Erase it to start again with an empty /home/user.',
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
  if (!(error instanceof VfsError)) return undefined
  if (!error.detail) return { code: error.code }
  return { code: error.code, detail: `${error.detail.name}: ${error.detail.message}` }
}

export type FailureFields = Pick<State, 'message' | 'code' | 'detail' | 'remedy'>

const FILES_REMAIN_MESSAGE = sentences(
  CANNOT_OPEN,
  'Files may still be there, and may come back after you restart the browser.',
)

/** Broken storage that only the user may have cleared: it can still have files. */
export const FILES_REMAIN: FailureFields = {
  message: sentences(FILES_REMAIN_MESSAGE, 'Erasing deletes them for good.'),
  code: VfsErrorCode.StorageRestartRequired,
  remedy: Remedy.EraseStorage,
}

/** The Failed state fields when erasing those files failed for `reason`. */
export function eraseFailure(reason: unknown): FailureFields {
  return {
    ...FILES_REMAIN,
    message: sentences(FILES_REMAIN_MESSAGE, ERASE_BY_HAND),
    detail: describe(reason),
  }
}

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
  // Chromium breaks the site's storage when its data is cleared while a page creates files there.
  if (verdict.code === VfsErrorCode.StorageRestartRequired)
    return { ...verdict, message: CANNOT_OPEN, remedy: Remedy.StartFresh }
  const { lead, hint, remedy } = ADVICE[verdict.code] ?? {}
  const message = sentences(lead, describe(error), hint)
  return remedy ? { message, remedy, ...verdict } : { message, ...verdict }
}

/** The Failed state fields for broken storage that was not cleared again, for `reason`. */
export function repairFailure(reason: unknown): FailureFields {
  const verdict = { code: VfsErrorCode.StorageRestartRequired, detail: describe(reason) }
  return { ...verdict, message: sentences(CANNOT_OPEN, CHECK_FAILED), remedy: Remedy.StartFresh }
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
