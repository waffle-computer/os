import type { RootedFilesystem } from '@waffle-os/runtime'
import { Kind } from '../disk'
import { checkedStat } from './entry'
import type { FileEntry } from './files'
import { streamFile } from './stream'
import { untilAbort, type WriteChunk } from './transfer'

export async function exportEntry(
  root: RootedFilesystem,
  path: string,
  entry: FileEntry,
  write: WriteChunk,
  signal: AbortSignal,
): Promise<void> {
  const stat = await checkedStat(root, path, entry, signal)
  if (stat.kind === Kind.File) return streamFile(root, path, stat, write, signal)
  if (stat.kind !== Kind.Directory) throw new Error('Only files and folders can be downloaded.')

  const loaded = await untilAbort(signal, () => import('./archive'))
  signal.throwIfAborted()
  await loaded.archive(root, path, stat, write, signal)
}
