import type { ProduceFile } from '../../session/home/transfer'
import type { PreparedDownload, SaveFile } from './download'

const DOWNLOADS = 'waffle-os-downloads'
const WRITABLE = { mode: 'exclusive', keepExistingData: false } as const
const BINARY = 'application/octet-stream'

interface Picker {
  showSaveFilePicker?(options: { suggestedName: string }): Promise<FileSystemFileHandle>
}

// A browser prompt or write can outlive the guest that requested it.
async function untilAbort(signal: AbortSignal, start: () => Promise<void>) {
  signal.throwIfAborted()
  const cancelled = Promise.withResolvers<never>()
  const cancel = () => cancelled.reject(signal.reason)
  signal.addEventListener('abort', cancel, { once: true })
  try {
    return await Promise.race([start(), cancelled.promise])
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

// Estimates can lag a staged write. Debit each chunk even if usage hasn't changed.
function temporarySpace() {
  let remaining = Infinity
  return async (bytes: number) => {
    const { quota, usage } = await navigator.storage.estimate()
    if (quota !== undefined && usage !== undefined) remaining = Math.min(remaining, quota - usage)
    remaining -= bytes
    if (remaining < 0) {
      throw new DOMException('Not enough space for this download.', 'QuotaExceededError')
    }
  }
}

async function stream(
  handle: FileSystemFileHandle,
  produce: ProduceFile,
  signal: AbortSignal,
  reserve?: (bytes: number) => Promise<void>,
) {
  signal.throwIfAborted()
  const output = await handle.createWritable(WRITABLE)
  const write = async (chunk: Uint8Array<ArrayBuffer>) => {
    if (reserve) await reserve(chunk.byteLength)
    signal.throwIfAborted()
    await output.write(chunk)
  }
  try {
    signal.throwIfAborted()
    await produce((chunk) => untilAbort(signal, () => write(chunk)), signal)
    signal.throwIfAborted()
    await output.close()
  } catch (error) {
    await output.abort(error).catch(() => {})
    throw error
  }
}

function lockName(id: string) {
  return DOWNLOADS + '/' + id
}

async function remove(directory: FileSystemDirectoryHandle, id: string) {
  try {
    await directory.removeEntry(id)
  } catch (error) {
    // Another tab may have removed a listed file before we acquired its lock.
    if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error
  }
}

async function reclaim(directory: FileSystemDirectoryHandle, signal: AbortSignal) {
  for await (const id of directory.keys()) {
    signal.throwIfAborted()
    await navigator.locks.request(
      lockName(id),
      { ifAvailable: true },
      (lock) => lock && remove(directory, id),
    )
  }
}

async function prepare(produce: ProduceFile, signal: AbortSignal): Promise<PreparedDownload> {
  const root = await navigator.storage.getDirectory()
  const directory = await root.getDirectoryHandle(DOWNLOADS, { create: true })
  await reclaim(directory, signal)
  signal.throwIfAborted()
  const id = crypto.randomUUID()
  const ready = Promise.withResolvers<PreparedDownload>()
  const dismissed = Promise.withResolvers<void>()
  function prepared(file: File): PreparedDownload {
    const url = URL.createObjectURL(file.slice(0, file.size, BINARY))
    return {
      url,
      dispose() {
        URL.revokeObjectURL(url)
        dismissed.resolve()
        return held
      },
    }
  }
  // Hold the lock from before creation through removal. A link click doesn't end the download.
  const held = navigator.locks.request(lockName(id), { signal }, async () => {
    const handle = await directory.getFileHandle(id, { create: true })
    try {
      await stream(handle, produce, signal, temporarySpace())
      const file = await handle.getFile()
      signal.throwIfAborted()
      ready.resolve(prepared(file))
      await dismissed.promise
    } finally {
      await remove(directory, id)
    }
  })
  held.catch(ready.reject)
  return ready.promise
}

export const saveFile: SaveFile = async (name, produce, signal) => {
  signal.throwIfAborted()
  const browser = window as Window & Picker
  const pick = browser.showSaveFilePicker?.bind(browser)
  if (!pick) return prepare(produce, signal)
  await untilAbort(signal, async () => {
    const handle = await pick({ suggestedName: name })
    await stream(handle, produce, signal)
  })
  return undefined
}
