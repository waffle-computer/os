import { Errno, type RootedFilesystem, type RuntimeFilesystem } from '@waffle-os/runtime'
import { Mode } from '../catalog'
import { decode, DURABLE, encode, errno, Kind, ROOT_OPTIONS } from '../disk'

export { Kind }
export const HOME_PATH = '~'
const PREFIX = HOME_PATH + '/'
const VISIBLE = 'visible'
const PREVIEW_BYTES = 1024 * 1024
const names = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export interface FileEntry {
  readonly name: string
  readonly path: string
  readonly kind: typeof Kind.File | typeof Kind.Directory
  readonly ino: bigint
}

function validName(name: string) {
  return (
    name !== '' &&
    name !== '.' &&
    name !== '..' &&
    name.isWellFormed() &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !name.includes('\0')
  )
}

function child(parent: string, name: string) {
  if (!validName(name) || !name.trim())
    throw new Error('Enter a name without slashes, other than . or ..')
  return parent + '/' + name
}

// Only the session translates display paths into arguments for the confined root.
function relative(path: string) {
  if (!path.startsWith(PREFIX)) throw new Error('Choose a path inside Home.')
  const value = path.slice(PREFIX.length)
  if (!value.split('/').every(validName)) throw new Error('Invalid path inside Home.')
  return value
}

function filename(bytes: Uint8Array) {
  try {
    return names.decode(bytes)
  } catch {
    // A replacement character could address a different file.
    return undefined
  }
}

export function fileError(error: unknown) {
  switch (errno(error)) {
    case Errno.EEXIST:
      return 'That name is already in use.'
    case Errno.ENOENT:
      return 'This item no longer exists.'
    case Errno.ENOTDIR:
      return 'This item is no longer a folder.'
    case Errno.ELOOP:
      return 'Files cannot follow symbolic links.'
    case Errno.ERANGE:
      return 'This file is too large to preview.'
    case Errno.ENAMETOOLONG:
      return 'Choose a shorter name.'
    default:
      return error instanceof Error ? error.message : 'Unable to access this item.'
  }
}

// A close rejects new work but lets admitted mutations settle before the session saves.
function mutations(signal: AbortSignal) {
  const writing = new Set<Promise<void>>()
  function mutation<Args extends unknown[]>(work: (...args: Args) => Promise<void>) {
    return (...args: Args) => {
      if (signal.aborted) return Promise.reject(signal.reason)
      const pending = work(...args)
      writing.add(pending)
      return pending.finally(() => writing.delete(pending))
    }
  }
  return { mutation, drain: () => Promise.allSettled(writing) }
}

export async function desktopFiles(fs: Pick<RuntimeFilesystem, 'root'>, home: string) {
  const root = await fs.root(home, ROOT_OPTIONS)
  const lifetime = new AbortController()
  const { signal } = lifetime
  const { mutation, drain } = mutations(signal)

  async function list(path: string) {
    signal.throwIfAborted()
    const entries: FileEntry[] = []
    for await (const page of root.readdir(path === HOME_PATH ? '.' : relative(path))) {
      for (const { name: bytes, kind, ino } of page) {
        if (kind !== Kind.File && kind !== Kind.Directory) continue
        const name = filename(bytes)
        if (name && validName(name)) entries.push({ name, path: path + '/' + name, kind, ino })
      }
    }
    return entries
  }

  async function kind(path: string) {
    signal.throwIfAborted()
    if (path === HOME_PATH) return Kind.Directory
    const stat = await root.stat(relative(path), { follow: false })
    if (stat.kind === Kind.File || stat.kind === Kind.Directory) return stat.kind
    throw new Error('Only files and folders can be opened.')
  }

  async function read(path: string) {
    signal.throwIfAborted()
    const { bytes } = await root.readFile(relative(path), { maxBytes: PREVIEW_BYTES })
    try {
      if (!bytes.includes(0)) return decode(bytes)
    } catch {
      // The bytes are not UTF-8 text.
    }
    throw new Error('This file does not contain UTF-8 text.')
  }

  async function create(parent: string, name: string, kind: FileEntry['kind'], text = '') {
    const path = relative(child(parent, name))
    if (kind === Kind.Directory) return root.mkdir(path, { mode: Mode.Executable })
    await root.replaceFile(path, encode(text), {
      exclusive: true,
      mode: Mode.Data,
      operation: crypto.randomUUID(),
      durability: VISIBLE,
    })
  }

  async function rename(entry: FileEntry, name: string) {
    const from = relative(entry.path)
    const parent = entry.path.slice(0, entry.path.lastIndexOf('/'))
    const to = relative(child(parent, name))
    await checkEntry(root, from, entry)
    signal.throwIfAborted()
    if (from !== to) await root.rename(from, to, { noReplace: true })
  }

  async function remove(entry: FileEntry) {
    const path = relative(entry.path)
    const file = await checkEntry(root, path, entry)
    signal.throwIfAborted()
    if (file.kind === Kind.Directory) {
      await root.unlink(path, { recursive: true })
      return
    }
    await root.unlink(path, { ifVersion: file.version })
  }

  async function watch(changed: () => void) {
    for await (const batch of root.watch({ signal, recursive: true })) {
      if (!signal.aborted && batch.kind !== DURABLE) changed()
    }
  }

  async function dispose() {
    lifetime.abort()
    await drain()
    await root.close()
  }

  return {
    list,
    kind,
    read,
    create: mutation(create),
    rename: mutation(rename),
    remove: mutation(remove),
    watch,
    dispose,
  }
}

async function checkEntry(root: RootedFilesystem, path: string, entry: FileEntry) {
  const stat = await root.stat(path, { follow: false })
  if (stat.ino !== entry.ino || stat.kind !== entry.kind) {
    throw new Error('This item has changed. Select it again.')
  }
  return stat
}

export type DesktopFiles = Awaited<ReturnType<typeof desktopFiles>>
