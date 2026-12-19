import { CLEAR_SITE_DATA_METHOD, CLEAR_SITE_DATA_PATH } from './site-data-contract'

/** What the browser's storage for this site was found to be before anything was deleted. */
export const StorageRepair = {
  /** It was broken and empty. The server had the browser clear it, so a new page can use it. */
  Cleared: 'cleared',
  /** It is not broken, perhaps because another tab repaired it. Nothing was deleted. */
  Working: 'working',
  /** Another tab runs a system on it, or the data changed meanwhile. Nothing was deleted. */
  Running: 'running',
  /** It is broken, but files may still be there. Nothing was deleted. */
  HoldsFiles: 'holds-files',
} as const
export type StorageRepair = (typeof StorageRepair)[keyof typeof StorageRepair]

/** How a session starts again when its page cannot run the workspace any more. */
export interface SiteData {
  /**
   * Note that a system runs here, so broken storage is not cleared while its files may remain. No
   * tab clears anything until the returned function says that the system is gone.
   */
  systemRuns(): () => void
  /** Clear storage that the browser left broken and empty; rejects when the clear did not run. */
  repairStorage(signal: AbortSignal): Promise<StorageRepair>
  /**
   * The same after `HoldsFiles`, once the user chose to delete those files. It deletes nothing that
   * a later system may have stored.
   */
  eraseStorage(signal: AbortSignal): Promise<StorageRepair>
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
/** Shared by every tab while it runs a system. A clear needs it alone. */
const RUNNING_LOCK = 'waffle-os-running'
/** In `localStorage` once a system ran, with a new value for each. Clearing the site's data removes it; damage to files does not. */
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
/**
 * How long the server may take for a new page or a clear. A clear answered much later could delete
 * what a page stored meanwhile.
 */
const ANSWER_TIMEOUT_MS = 15_000

const STAYED = 'The page did not reload. Reload it yourself.'
const REFUSED = 'The server did not clear the data'
const STILL_BROKEN = 'The browser did not clear the data when the server was asked to.'

/** Chromium also says what uses the space; a kind that uses none is missing. */
interface DetailedEstimate extends StorageEstimate {
  readonly usageDetails?: { readonly fileSystem?: number }
}

/** Stands in for the note where the browser refuses to say whether there is one. */
const UNKNOWN_NOTE = 'unknown'

/**
 * The note of the system that ran here last, in any tab, since the site's data was cleared. With
 * one, files may still be here. Broken storage cannot say: it cannot be listed, and Chromium breaks
 * the same way when only its index of the files is unreadable.
 */
function lastSystem({ localStorage }: SiteDataHost): string | null {
  try {
    return localStorage().getItem(FILES_KEY)
  } catch {
    return UNKNOWN_NOTE
  }
}

/** Whether a clear or a new system replaced `system` as the last one. */
const changes = (host: SiteDataHost, system: string | null) => () => lastSystem(host) !== system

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
 * Whether the site cannot create a directory any more. A root from before a clear fails the same
 * way on a site that works, and the clear can come just after the root was asked for. So a second
 * root has to fail too.
 */
async function isBroken(host: SiteDataHost): Promise<boolean> {
  const changed = changes(host, lastSystem(host))
  return (await refusesDirectory(host, changed)) && refusesDirectory(host, changed)
}

/** Only the error of a broken site counts: after any other, a new page finds out more. */
async function refusesDirectory(host: SiteDataHost, changed: () => boolean): Promise<boolean> {
  const root = await host.storage.getDirectory()
  // In Chromium, using a root from before a clear can delete what was stored since.
  if (changed()) return false
  const name = `${PROBE_PREFIX}${crypto.randomUUID()}`
  try {
    await root.getDirectoryHandle(name, { create: true })
  } catch (error) {
    return error instanceof DOMException && error.name === BROKEN_ERROR
  }
  // The root may be from before a clear by now. Left behind, the directory is empty and harmless.
  if (!changed()) await root.removeEntry(name).catch(() => {})
  return false
}

async function clear(host: SiteDataHost, signal: AbortSignal, timeoutMs: number): Promise<void> {
  const { ok, status } = await host.fetch(CLEAR_SITE_DATA_PATH, {
    method: CLEAR_SITE_DATA_METHOD,
    cache: 'no-store',
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
  })
  if (!ok) throw new Error(`${REFUSED} (status ${status}).`)
  // Chromium hides `Clear-Site-Data` from the page, so only the storage tells whether it was sent.
  if (await isBroken(host)) throw new Error(STILL_BROKEN)
}

/** What the user was asked about: the last system whose files an erase would delete, if known. */
interface Question {
  readonly system: string | null
}

export function siteData(host: SiteDataHost, timeoutMs = ANSWER_TIMEOUT_MS): SiteData {
  let asked: Question | undefined

  const repair = async (signal: AbortSignal, answered?: Question): Promise<StorageRepair> => {
    signal.throwIfAborted()
    const { system } = answered ?? { system: lastSystem(host) }
    const changed = changes(host, system)
    if (changed()) return StorageRepair.Running
    const full = await takesSpace(host)
    const broken = await isBroken(host)
    // Read last, as another tab may have started a system during the checks.
    if (changed()) return StorageRepair.Running
    if (!broken) return StorageRepair.Working
    if (!answered && (full || system !== null)) {
      asked = { system }
      return StorageRepair.HoldsFiles
    }
    signal.throwIfAborted()
    await clear(host, signal, timeoutMs)
    return StorageRepair.Cleared
  }

  const repairAlone = (signal: AbortSignal, answered?: Question) =>
    host.locks.request(REPAIR_LOCK, { signal }, () =>
      host.locks.request(RUNNING_LOCK, { ifAvailable: true }, (lock) =>
        lock ? repair(signal, answered) : StorageRepair.Running,
      ),
    )

  return {
    systemRuns() {
      try {
        host.localStorage().setItem(FILES_KEY, crypto.randomUUID())
      } catch {
        // Without the note, the space in use still tells.
      }
      const ended = Promise.withResolvers<void>()
      const held = host.locks.request(RUNNING_LOCK, { mode: 'shared' }, () => ended.promise)
      // A page that is refused locks cannot join the workspace's presence either.
      held.catch(() => {})
      return ended.resolve
    },
    repairStorage: (signal) => repairAlone(signal),
    // Without a question there is no answer, so it is the careful repair that asks one.
    eraseStorage: (signal) => repairAlone(signal, asked),
    reload: () => {
      host.reload()
      return new Promise((_, reject) => {
        setTimeout(() => reject(new Error(STAYED)), timeoutMs)
      })
    },
  }
}
