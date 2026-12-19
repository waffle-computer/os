import { CLEAR_SITE_DATA_METHOD, CLEAR_SITE_DATA_PATH } from './site-data-contract'

export const StorageRepair = {
  Cleared: 'cleared',
  Working: 'working',
  /** Another system is running or the storage changed. Reload without touching it. */
  Running: 'running',
  /** The browser cannot open storage. Only the user can decide to erase it. */
  HoldsFiles: 'holds-files',
} as const
export type StorageRepair = (typeof StorageRepair)[keyof typeof StorageRepair]

export interface SiteData {
  /** Wait before creating a runtime. Release only after disposing it. */
  acquire(signal: AbortSignal): Promise<() => void>
  /** Check the storage and remember what the user is asked about. Never sends a clear. */
  repairStorage(signal: AbortSignal): Promise<StorageRepair>
  /** Check again and erase only the storage the user agreed to erase. */
  eraseStorage(signal: AbortSignal): Promise<StorageRepair>
  reload(): Promise<never>
}

export interface SiteDataHost {
  readonly storage: Pick<StorageManager, 'getDirectory'>
  readonly locks: Pick<LockManager, 'request'>
  localStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
  fetch(path: string, init: RequestInit): Promise<Response>
  reload(): void
}

const REPAIR_LOCK = 'waffle-os-storage-repair'
const RUNNING_LOCK = 'waffle-os-running'
export const ERASE_TICKET = 'waffle-os-erase-ticket'
const PROBE_PREFIX = 'waffle-os-storage-probe-'
const BROKEN_ERROR = 'InvalidStateError'
const ANSWER_TIMEOUT_MS = 15_000
const STAYED = 'The page did not reload. Reload it yourself.'
const REFUSED = 'The server did not clear the data'
const STILL_BROKEN = 'The browser did not clear the data when the server was asked to.'

/** An abort cancels a queued request. Once granted, only disposal may release it. */
function acquire(host: SiteDataHost, signal: AbortSignal): Promise<() => void> {
  const grant = Promise.withResolvers<() => void>()
  const release = Promise.withResolvers<void>()
  const held = host.locks.request(RUNNING_LOCK, { mode: 'shared', signal }, (lock) => {
    signal.throwIfAborted()
    if (!lock) throw new Error('The browser refused the workspace storage lock.')
    // Revoke every outstanding prompt before the first disk write. Removing a key
    // does not need quota, even when a write to localStorage would fail.
    const storage = host.localStorage()
    storage.removeItem(ERASE_TICKET)
    if (storage.getItem(ERASE_TICKET) !== null) {
      throw new Error('The browser could not cancel an earlier erase prompt.')
    }
    grant.resolve(release.resolve)
    return release.promise
  })
  held.catch(grant.reject)
  return grant.promise
}

interface Question {
  readonly ticket: string | null
  readonly root: FileSystemDirectoryHandle
}

async function snapshot(host: SiteDataHost): Promise<Question> {
  const ticket = host.localStorage().getItem(ERASE_TICKET)
  return { ticket, root: await host.storage.getDirectory() }
}

/** Concurrent prompts share a ticket until a boot revokes it or a clear replaces the bucket. */
function ask(host: SiteDataHost, question: Question): Question {
  const storage = host.localStorage()
  const ticket = question.ticket ?? crypto.randomUUID()
  if (!question.ticket) storage.setItem(ERASE_TICKET, ticket)
  if (!ticket || storage.getItem(ERASE_TICKET) !== ticket) {
    throw new Error('The browser could not record a storage check.')
  }
  return { ticket, root: question.root }
}

/** A failed comparison must never look like a failed directory creation. */
async function current(
  host: SiteDataHost,
  question: Question,
  signal: AbortSignal,
): Promise<boolean> {
  signal.throwIfAborted()
  if (host.localStorage().getItem(ERASE_TICKET) !== question.ticket) return false
  const fresh = await host.storage.getDirectory()
  const same = await question.root.isSameEntry(fresh)
  signal.throwIfAborted()
  return same && host.localStorage().getItem(ERASE_TICKET) === question.ticket
}

/** In Chromium even a lookup or cleanup on an old root can delete a newer system's files. */
async function probe(
  host: SiteDataHost,
  question: Question,
  signal: AbortSignal,
): Promise<StorageRepair> {
  const root = await host.storage.getDirectory()
  if (!(await question.root.isSameEntry(root))) return StorageRepair.Running
  const target = { ticket: question.ticket, root }
  if (!(await current(host, target, signal))) return StorageRepair.Running
  const name = `${PROBE_PREFIX}${crypto.randomUUID()}`
  try {
    await root.getDirectoryHandle(name, { create: true })
  } catch (error) {
    if (error instanceof DOMException && error.name === BROKEN_ERROR)
      return StorageRepair.HoldsFiles
    return StorageRepair.Working
  }
  if (!(await current(host, target, signal))) return StorageRepair.Running
  await root.removeEntry(name).catch(() => {})
  return StorageRepair.Working
}

async function inspect(
  host: SiteDataHost,
  question: Question,
  signal: AbortSignal,
): Promise<StorageRepair> {
  const first = await probe(host, question, signal)
  if (first !== StorageRepair.HoldsFiles) return first
  const second = await probe(host, question, signal)
  if (second !== StorageRepair.HoldsFiles) return second
  if (!(await current(host, question, signal))) return StorageRepair.Running
  return StorageRepair.HoldsFiles
}

async function clear(host: SiteDataHost, signal: AbortSignal, timeoutMs: number): Promise<void> {
  const { ok, status } = await host.fetch(CLEAR_SITE_DATA_PATH, {
    method: CLEAR_SITE_DATA_METHOD,
    cache: 'no-store',
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
  })
  if (!ok) throw new Error(`${REFUSED} (status ${status}).`)
  // Chromium hides Clear-Site-Data from fetch. Check the new storage directly.
  const result = await inspect(host, await snapshot(host), signal)
  if (result === StorageRepair.HoldsFiles) throw new Error(STILL_BROKEN)
}

export function siteData(host: SiteDataHost, timeoutMs = ANSWER_TIMEOUT_MS): SiteData {
  let asked: Question | undefined

  const repair = async (signal: AbortSignal, answered?: Question): Promise<StorageRepair> => {
    signal.throwIfAborted()
    const question = answered ?? (await snapshot(host))
    const result = await inspect(host, question, signal)
    if (result !== StorageRepair.HoldsFiles) return result
    if (!answered) {
      asked = ask(host, question)
      return StorageRepair.HoldsFiles
    }
    if (!(await current(host, answered, signal)) || asked !== answered) return StorageRepair.Running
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
    acquire(signal) {
      // Even a failed or cancelled attempt makes an earlier erase question obsolete.
      asked = undefined
      return acquire(host, signal)
    },
    repairStorage(signal) {
      asked = undefined
      return repairAlone(signal)
    },
    async eraseStorage(signal) {
      signal.throwIfAborted()
      const answer = asked
      if (!answer) return StorageRepair.Running
      const result = await repairAlone(signal, answer)
      if (asked === answer) asked = undefined
      return result
    },
    reload: () => {
      host.reload()
      return new Promise((_, reject) => {
        setTimeout(() => reject(new Error(STAYED)), timeoutMs)
      })
    },
  }
}
