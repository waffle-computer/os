import type { RootedFilesystem, VfsPathStat } from '@waffle-os/runtime'

export const changed = (path: string) => new Error(`“${path}” changed. Select it again.`)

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
