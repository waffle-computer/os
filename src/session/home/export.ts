import type { RootedFilesystem } from '@waffle-os/runtime'
import { aborted } from '../attempt'
import { Kind } from '../disk'
import type { FileEntry } from './files'
import { checkedStat, streamFile } from './stream'
import type { WriteChunk } from './transfer'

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

  const loaded = await Promise.race([import('./archive'), aborted(signal)])
  if (!loaded) throw signal.reason
  signal.throwIfAborted()
  await loaded.archive(root, path, stat, write, signal)
}
