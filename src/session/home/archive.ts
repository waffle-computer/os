import type { DirectoryEntry, RootedFilesystem, VfsPathStat } from '@waffle-os/runtime'
import { createTarPacker, type TarPackController } from 'modern-tar'
import { Mode } from '../catalog'
import { Kind } from '../disk'
import { checkedStat } from './entry'
import { filename, validName } from './paths'
import { checkCurrent, streamFile } from './stream'
import type { WriteChunk } from './transfer'

const NS_PER_MS = 1_000_000n
// A tar reader may strip a leading byte-order mark from either USTAR path field.
const UNSAFE_PREFIX = /^(?:[a-z]:|\uFEFF)/i

function safeName(name: string | undefined, path: string) {
  if (!name || !validName(name) || UNSAFE_PREFIX.test(name))
    throw new Error(`“${path}” contains an unsafe name and cannot be downloaded.`)
  return name
}

interface Archive {
  root: RootedFilesystem
  controller: TarPackController
  signal: AbortSignal
}

async function child(archive: Archive, parent: string, prefix: string, entry: DirectoryEntry) {
  const name = safeName(filename(entry.name), parent)
  const path = parent + '/' + name
  if (entry.kind === Kind.Link) throw new Error(`Cannot download the symbolic link “${path}”.`)
  if (entry.kind !== Kind.File && entry.kind !== Kind.Directory)
    throw new Error(`Cannot download “${path}”. Only files and folders are supported.`)
  const stat = await checkedStat(archive.root, path, entry, archive.signal)
  await add(archive, path, prefix + '/' + name, stat)
}

async function add(archive: Archive, path: string, name: string, stat: VfsPathStat): Promise<void> {
  const { root, controller, signal } = archive
  signal.throwIfAborted()
  const folder = stat.kind === Kind.Directory
  const body = controller.add({
    name: folder ? name + '/' : name,
    type: folder ? Kind.Directory : Kind.File,
    size: folder ? 0 : Number(stat.size),
    mode: stat.mode & Mode.Permissions,
    mtime: new Date(Number(stat.mtimeNs / NS_PER_MS)),
  })
  if (!folder) {
    const writer = body.getWriter()
    await streamFile(root, path, stat, (bytes) => writer.write(bytes), signal)
    return writer.close()
  }
  await body.close()
  signal.throwIfAborted()
  for await (const page of root.readdir(path)) {
    await checkCurrent(root, path, stat, signal)
    for (const entry of page) await child(archive, path, name, entry)
  }
  await checkCurrent(root, path, stat, signal)
}

export async function archive(
  root: RootedFilesystem,
  path: string,
  stat: VfsPathStat,
  write: WriteChunk,
  signal: AbortSignal,
) {
  const name = safeName(path.slice(path.lastIndexOf('/') + 1), path)
  const { controller, readable } = createTarPacker()
  const output = readable.pipeTo(new WritableStream({ write }), { signal })
  const producer = add({ root, controller, signal }, path, name, stat).then(() =>
    controller.finalize(),
  )
  try {
    await Promise.all([producer, output])
  } catch (error) {
    // Unblock a backpressured body and join all guest reads before Home can close.
    controller.error(error)
    await Promise.allSettled([producer, output])
    throw error
  }
  signal.throwIfAborted()
}
