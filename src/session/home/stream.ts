import type { RevisionReader, RootedFilesystem, VfsPathStat } from '@waffle-os/runtime'
import type { WriteChunk } from './transfer'

const CHUNK_BYTES = 512 * 1024
const changed = (path: string) => new Error(`“${path}” changed. Select it again.`)

export async function checkedStat(
  root: RootedFilesystem,
  path: string,
  expected: Pick<VfsPathStat, 'ino' | 'kind'>,
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  const stat = await root.stat(path, { follow: false })
  signal.throwIfAborted()
  if (stat.ino !== expected.ino || stat.kind !== expected.kind) throw changed(path)
  return stat
}

function checkRevision(
  path: string,
  stat: VfsPathStat,
  revision: Pick<RevisionReader, 'version' | 'size'>,
) {
  const { version, size } = revision
  if (
    size !== stat.size ||
    version.file !== stat.version.file ||
    version.content !== stat.version.content ||
    version.metadata !== stat.version.metadata
  )
    throw changed(path)
}

export async function checkCurrent(
  root: RootedFilesystem,
  path: string,
  stat: VfsPathStat,
  signal: AbortSignal,
) {
  const current = await checkedStat(root, path, stat, signal)
  if (current.version.entry !== stat.version.entry) throw changed(path)
  checkRevision(path, stat, current)
}

async function copy(
  path: string,
  revision: RevisionReader,
  write: WriteChunk,
  signal: AbortSignal,
) {
  let offset = 0n
  while (offset < revision.size) {
    signal.throwIfAborted()
    const length = Math.min(CHUNK_BYTES, Number(revision.size - offset))
    const bytes = new Uint8Array(length)
    const read = await revision.read(bytes, offset)
    signal.throwIfAborted()
    if (read !== length) throw new Error(`Could not read all of “${path}”.`)
    await write(bytes)
    offset += BigInt(read)
  }
}

export async function streamFile(
  root: RootedFilesystem,
  path: string,
  stat: VfsPathStat,
  write: WriteChunk,
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  const revision = await root.openRevision(path)
  try {
    signal.throwIfAborted()
    checkRevision(path, stat, revision)
    // The handle pins an inode, but the name may already refer to a replacement.
    await checkCurrent(root, path, stat, signal)
    await copy(path, revision, write, signal)
    await checkCurrent(root, path, stat, signal)
  } finally {
    await revision.close()
  }
  signal.throwIfAborted()
}
