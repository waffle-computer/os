import { Errno, type RootedFilesystem, type RuntimeFilesystem } from '@waffle-os/runtime'
import { Mode } from './catalog.ts'

export const Kind = { Directory: 'directory', File: 'file', Link: 'symlink' } as const
export const DURABLE = 'durable'
export const COMMITTED = 'committed'
export const ROOT_OPTIONS = { symlinks: 'reject' } as const
const ROOT_UID = 0
const WRITE = 'write'
const CHUNK = 512 * 1024
const READ_FILE_LIMIT = 64 * 1024 * 1024
const decoder = new TextDecoder('utf-8', { fatal: true })
export const encode = (text: string) => new TextEncoder().encode(text)
export const decode = (bytes: Uint8Array) => decoder.decode(bytes)
export const conflict = (path: string) => new Error('Unexpected workspace entry at /' + path)

export function errno(error: unknown) {
  return error instanceof Error && 'errno' in error ? error.errno : undefined
}
export async function rooted<T>(
  fs: Pick<RuntimeFilesystem, 'root'>,
  work: (root: RootedFilesystem) => Promise<T>,
) {
  const root = await fs.root('/', ROOT_OPTIONS)
  try {
    return await work(root)
  } finally {
    await root.close()
  }
}

export async function stat(root: RootedFilesystem, path: string) {
  try {
    return await root.stat(path, { follow: false })
  } catch (error) {
    if (errno(error) !== Errno.ENOENT) throw error
    return undefined
  }
}
type Entry = Awaited<ReturnType<RootedFilesystem['stat']>>
export function owned(entry: Entry | undefined, kind: Entry['kind'], mode?: number) {
  return (
    entry?.kind === kind &&
    entry.uid === ROOT_UID &&
    entry.gid === ROOT_UID &&
    (mode === undefined || (entry.mode & Mode.Permissions) === mode)
  )
}
export async function directory(
  root: RootedFilesystem,
  path: string,
  create = false,
  mode: number = Mode.Executable,
) {
  const entry = await stat(root, path)
  if (!entry && create) return root.mkdir(path, { mode })
  if (!owned(entry, Kind.Directory, mode)) throw conflict(path)
}
export async function link(root: RootedFilesystem, path: string) {
  const entry = await stat(root, path)
  if (!entry) return
  if (!owned(entry, Kind.Link)) throw conflict(path)
  return { target: decode(await root.readlink(path)), version: entry.version }
}
export async function names(root: RootedFilesystem, path: string) {
  const result: string[] = []
  for await (const page of root.readdir(path)) {
    for (const entry of page) result.push(decode(entry.name))
  }
  return result
}

const UNSAVED = 'Storage did not confirm a durable save.'

export async function sync(root: RootedFilesystem) {
  if ((await root.sync()).kind !== DURABLE) throw new Error(UNSAVED)
}

/** Only the OPFS root is durable. Memory mounts return volatile barriers in the same call. */
export async function checkpoint(fs: RuntimeFilesystem) {
  const receipts = await fs.sync()
  if (!receipts.some((receipt) => receipt.kind === DURABLE)) throw new Error(UNSAVED)
}

export async function write(
  root: RootedFilesystem,
  path: string,
  bytes: Uint8Array,
  mode: number,
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  const file = await root.open(path, { access: WRITE, create: true, exclusive: true, mode })
  try {
    let offset = 0
    while (offset < bytes.length) {
      signal.throwIfAborted()
      const part = bytes.subarray(offset, offset + CHUNK)
      const written = await file.write(part)
      if (written <= 0 || written > part.length) throw new Error('Short write at /' + path)
      offset += written
    }
  } finally {
    await file.close()
  }
  signal.throwIfAborted()
}

export async function readImageFile(
  root: RootedFilesystem,
  path: string,
  size: number,
  signal?: AbortSignal,
) {
  if (size <= READ_FILE_LIMIT) return root.readFile(path, { maxBytes: size })
  const reader = await root.openRevision(path)
  try {
    if (reader.size !== BigInt(size)) throw conflict(path)
    const bytes = new Uint8Array(size)
    let offset = 0
    while (offset < size) {
      signal?.throwIfAborted()
      const count = await reader.read(bytes.subarray(offset, offset + CHUNK), BigInt(offset))
      if (!count) throw conflict(path)
      offset += count
    }
    return { bytes, version: reader.version }
  } finally {
    await reader.close()
  }
}

export async function digest(bytes: Uint8Array) {
  const hash = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>)
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export async function removeTree(root: RootedFilesystem, path: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const entry = await stat(root, path)
  if (!entry) return
  if (entry.kind === Kind.Directory) {
    const children = await names(root, path)
    for (const name of children) await removeTree(root, path + '/' + name, signal)
    signal.throwIfAborted()
    return root.rmdir(path)
  }
  signal.throwIfAborted()
  await root.unlink(path, { ifVersion: entry.version })
}
