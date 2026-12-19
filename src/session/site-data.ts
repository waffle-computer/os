import { CLEAR_SITE_DATA_METHOD, CLEAR_SITE_DATA_PATH } from './site-data-contract'

/** What the browser's storage for this site was found to be before anything was deleted. */
export const StorageRepair = {
  /** It was broken and empty. The server had the browser clear it, so a new page can use it. */
  Cleared: 'cleared',
  /** It is not broken, perhaps because another tab repaired it. Nothing was deleted. */
  Working: 'working',
  /** It is broken, but files may still be there. Nothing was deleted. */
  HoldsFiles: 'holds-files',
} as const
export type StorageRepair = (typeof StorageRepair)[keyof typeof StorageRepair]

/** How a session starts again when its page cannot run the workspace any more. */
export interface SiteData {
  /** Note that a system ran here, so broken storage is not cleared while its files may remain. */
  rememberFiles(): void
  /** Clear storage that the browser left broken and empty; rejects when the clear did not run. */
  repairStorage(signal: AbortSignal): Promise<StorageRepair>
  /** Load the page again. Settles only by rejecting, when the page is still here. */
  reload(): Promise<never>
}

/** The parts of the browser this needs; tests stand in for them. */
export interface SiteDataHost {
  readonly storage: Pick<StorageManager, 'getDirectory' | 'estimate'>
  readonly locks: Pick<LockManager, 'request'>
  /** Throws where the browser refuses it. */
  localStorage(): Pick<Storage, 'getItem' | 'setItem'>
  fetch(path: string, init: RequestInit): Promise<Response>
  reload(): void
}

/** One tab at a time checks and clears, so no tab clears what another one just repaired. */
const REPAIR_LOCK = 'waffle-os-storage-repair'
/** In `localStorage` once a system ran. Clearing the site's data removes it; damage to files does not. */
const FILES_KEY = 'waffle-os-has-files'
/**
 * Chromium can go on counting what a page was writing when its data was cleared: 4 MiB was seen.
 * A system that ran takes more than this from its first save on.
 */
const LEFTOVER_BYTES = 16 * 1024 * 1024
/** Name prefix of the empty directory that tells whether the site can still create one. */
const PROBE_PREFIX = 'waffle-os-storage-probe-'
/** What every create answers in a Chromium site whose storage a clear broke. */
const BROKEN_ERROR = 'InvalidStateError'
/** Generous: a reload replaces the page as soon as the server answers. */
const RELOAD_TIMEOUT_MS = 15_000

const STAYED = 'The page did not reload. Reload it yourself.'
const REFUSED = 'The server did not clear the data'
const STILL_BROKEN = 'The browser did not clear the data when the server was asked to.'

/** Chromium also says what uses the space; a kind that uses none is missing. */
interface DetailedEstimate extends StorageEstimate {
  readonly usageDetails?: { readonly fileSystem?: number }
}

/**
 * Whether a system ran here, in any tab, since the site's data was last cleared, so files may still
 * be here. Broken storage cannot say: it cannot be listed, and Chromium breaks the same way when
 * only its index of the files is unreadable.
 */
function remembersFiles({ localStorage }: SiteDataHost): boolean {
  try {
    return localStorage().getItem(FILES_KEY) !== null
  } catch {
    return true
  }
}

/**
 * Whether the browser counts more than a clear leaves. This catches files of a system that ran
 * before there was a note. No number counts as files.
 */
async function takesSpace(host: SiteDataHost): Promise<boolean> {
  const { usage, usageDetails }: DetailedEstimate = await host.storage.estimate()
  const used = usageDetails ? (usageDetails.fileSystem ?? 0) : usage
  return used === undefined || used > LEFTOVER_BYTES
}

/**
 * Whether the site can still create a directory. Only the error of a broken site counts as broken:
 * after any other, a new page finds out more.
 */
async function isBroken(storage: SiteDataHost['storage']): Promise<boolean> {
  const root = await storage.getDirectory()
  const name = `${PROBE_PREFIX}${crypto.randomUUID()}`
  try {
    await root.getDirectoryHandle(name, { create: true })
  } catch (error) {
    return error instanceof DOMException && error.name === BROKEN_ERROR
  }
  // Left behind it is empty and harmless.
  await root.removeEntry(name).catch(() => {})
  return false
}

async function clear(host: SiteDataHost, signal: AbortSignal): Promise<void> {
  const { ok, status } = await host.fetch(CLEAR_SITE_DATA_PATH, {
    method: CLEAR_SITE_DATA_METHOD,
    cache: 'no-store',
    signal,
  })
  if (!ok) throw new Error(`${REFUSED} (status ${status}).`)
  // Chromium hides `Clear-Site-Data` from the page, so only the storage tells whether it was sent.
  if (await isBroken(host.storage)) throw new Error(STILL_BROKEN)
}

async function repair(host: SiteDataHost, signal: AbortSignal): Promise<StorageRepair> {
  signal.throwIfAborted()
  const full = await takesSpace(host)
  if (!(await isBroken(host.storage))) return StorageRepair.Working
  // The note is read last: another tab may have started a system during the checks before it.
  if (full || remembersFiles(host)) return StorageRepair.HoldsFiles
  signal.throwIfAborted()
  await clear(host, signal)
  return StorageRepair.Cleared
}

export function siteData(host: SiteDataHost, reloadTimeoutMs = RELOAD_TIMEOUT_MS): SiteData {
  return {
    rememberFiles() {
      try {
        host.localStorage().setItem(FILES_KEY, '')
      } catch {
        // Without the note, the space in use still tells.
      }
    },
    repairStorage: (signal) =>
      host.locks.request(REPAIR_LOCK, { signal }, () => repair(host, signal)),
    reload: () => {
      host.reload()
      return new Promise((_, reject) => {
        setTimeout(() => reject(new Error(STAYED)), reloadTimeoutMs)
      })
    },
  }
}
